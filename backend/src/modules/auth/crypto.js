'use strict';

// Passwords (scrypt) and signed session tokens (HMAC-SHA256). Node's crypto only, no dependency.

const crypto = require('crypto');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const scrypt = (password, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );

// Vietnamese typed with Unikey/EVKey (or pasted from Word) may arrive as NFC or NFD: the same visible
// password, different bytes. New hashes use NFC; checks try NFC first, then the raw input for hashes
// made before this normalisation existed.
const nfc = (p) => String(p ?? '').normalize('NFC');

/** "scrypt$<salt b64>$<hash b64>" */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(nfc(password), salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) {
    await scrypt(String(password), 'timing-equalizer'); // same cost as a real check
    return false;
  }
  const expected = Buffer.from(hash, 'base64');
  const same = async (p) => {
    const key = await scrypt(p, Buffer.from(salt, 'base64'));
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
  };
  const raw = String(password ?? '');
  if (await same(nfc(raw))) return true;
  return raw !== nfc(raw) ? same(raw) : false;
}

/** Rules a new password must meet; returns a message or null. */
function passwordProblem(password) {
  const p = nfc(password);
  if (p.length < 8) return 'Mật khẩu cần ít nhất 8 ký tự';
  if (p.length > 200) return 'Mật khẩu quá dài';
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return 'Mật khẩu cần có cả chữ và số';
  return null;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sign = (secret, body) => b64url(crypto.createHmac('sha256', secret).update(body).digest());

/** token = "<userId>.<tokenVersion>.<expiresAtSeconds>.<signature>" */
function issueToken(secret, { userId, tokenVersion }, ttlSeconds, now = Date.now()) {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  const body = `${userId}.${tokenVersion}.${exp}`;
  return `${body}.${sign(secret, body)}`;
}

/** {userId, tokenVersion} or null (bad signature, malformed, expired). */
function readToken(secret, token, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || !parts.slice(0, 3).every((x) => /^\d{1,12}$/.test(x))) return null;
  const body = parts.slice(0, 3).join('.');
  const a = Buffer.from(parts[3]);
  const b = Buffer.from(sign(secret, body));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Number(parts[2]) * 1000 <= now) return null;
  return { userId: Number(parts[0]), tokenVersion: Number(parts[1]) };
}

// Password reset codes: 8 characters without look-alikes (no 0/O, 1/I/L), shown as ABCD-EFGH.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newResetCode() {
  let c = '';
  for (const b of crypto.randomBytes(8)) c += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}
/** What the user typed -> canonical form: upper case, no spaces or dashes. */
const cleanCode = (code) =>
  String(code || '')
    .toUpperCase()
    .replace(/[\s-]/g, '');
/** HMAC of the code bound to one account, so a stolen table row is useless for another account. */
const hashResetCode = (secret, userId, code) => crypto.createHmac('sha256', secret).update(`reset:${userId}:${cleanCode(code)}`).digest('hex');
function sameHash(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { hashPassword, verifyPassword, passwordProblem, issueToken, readToken, newResetCode, cleanCode, hashResetCode, sameHash };
