#!/usr/bin/env node
'use strict';

/*
 * Đặt lại mật khẩu ngay trên máy chạy server, khi không đăng nhập được (kể cả admin duy nhất).
 * Đọc MYSQL_* từ ../.env như server.
 *
 *   node scripts/reset-password.js --list              xem các tài khoản và trạng thái
 *   node scripts/reset-password.js admin               đặt mật khẩu mới cho "admin" (hỏi 2 lần, không hiện chữ)
 *   node scripts/reset-password.js admin --unlock      đồng thời mở khoá tài khoản nếu đang bị khoá
 *   node scripts/reset-password.js admin --check       chỉ kiểm tra một mật khẩu có đúng không (không sửa gì)
 *
 * Đổi mật khẩu sẽ đăng xuất mọi phiên cũ của tài khoản đó.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { hashPassword, verifyPassword, passwordProblem } = require('../src/modules/auth/crypto');

const ROOT_ENV = path.resolve(__dirname, '../../.env');
if (fs.existsSync(ROOT_ENV) && typeof process.loadEnvFile === 'function') process.loadEnvFile(ROOT_ENV);

const DEPT = { admin: 'Quản trị', sale: 'Kinh doanh', inventory: 'Kho', marketing: 'Marketing', accounting: 'Kế toán' };

/** Hidden prompt (shows * per key). Lines are queued, so piped input (echo ... |) also works. */
let rl = null;
let muted = false;
const lines = [];
const waiting = [];
function askHidden(question) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
    rl._writeToOutput = (s) => rl.output.write(muted && !/^\r?\n$/.test(s) ? '*'.repeat(s.length) : s);
    rl.on('line', (l) => (waiting.length ? waiting.shift()(l) : lines.push(l)));
    rl.on('close', () => waiting.splice(0).forEach((r) => r('')));
  }
  process.stdout.write(question);
  muted = true;
  return new Promise((resolve) => {
    const done = (l) => {
      muted = false;
      if (!process.stdin.isTTY) process.stdout.write('\n');
      resolve(l);
    };
    if (lines.length) done(lines.shift());
    else waiting.push(done);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const username = (args.find((a) => !a.startsWith('--')) || '').trim().toLowerCase();
  if (!process.env.MYSQL_USER) throw new Error('Chưa có MYSQL_USER trong .env');
  const mysql = require('mysql2/promise'); // eslint-disable-line global-require
  const db = await mysql.createConnection({
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE || 'data_flow',
  });
  try {
    if (flags.has('--list') || !username) {
      const [rows] = await db.query('SELECT id, username, display_name, department, is_active, last_login_at FROM app_users ORDER BY id');
      if (!rows.length) console.log('Chưa có tài khoản nào: mở dashboard và tạo quản trị viên đầu tiên.');
      for (const r of rows) {
        console.log(
          `${String(r.id).padStart(3)}  ${r.username.padEnd(20)} ${(DEPT[r.department] || r.department).padEnd(11)} ${r.is_active ? 'hoạt động' : 'ĐANG KHOÁ'}  ${r.display_name || ''}`,
        );
      }
      if (!username) console.log('\nDùng: node scripts/reset-password.js <tên đăng nhập> [--unlock | --check]');
      return;
    }
    const [[user]] = await db.query('SELECT id, username, department, is_active, password_hash FROM app_users WHERE username = ?', [username]);
    if (!user) throw new Error(`Không có tài khoản "${username}". Xem danh sách: node scripts/reset-password.js --list`);

    if (flags.has('--check')) {
      const ok = await verifyPassword(await askHidden(`Mật khẩu của ${user.username}: `), user.password_hash);
      console.log(ok ? '✓ Mật khẩu đúng.' : '✗ Mật khẩu KHÔNG đúng.');
      if (ok && !user.is_active) console.log('  Nhưng tài khoản đang bị khoá: chạy lại với --unlock, hoặc mở khoá ở trang Phân quyền.');
      return;
    }

    const pw = await askHidden(`Mật khẩu mới cho ${user.username}: `);
    const problem = passwordProblem(pw);
    if (problem) throw new Error(problem);
    if ((await askHidden('Nhập lại mật khẩu mới: ')) !== pw) throw new Error('Hai lần nhập không khớp');
    const unlock = flags.has('--unlock');
    await db.query(
      `UPDATE app_users SET password_hash = ?, token_version = token_version + 1, updated_at = UTC_TIMESTAMP(6)${unlock ? ', is_active = 1' : ''} WHERE id = ?`,
      [await hashPassword(pw), user.id],
    );
    await db.query('UPDATE app_password_resets SET used_at = UTC_TIMESTAMP(6) WHERE user_id = ? AND used_at IS NULL', [user.id]).catch(() => {});
    await db
      .query("INSERT INTO ops_audit_log (occurred_at, username, action, target, success, ip, detail) VALUES (UTC_TIMESTAMP(6), 'console', 'password_reset_console', ?, 1, 'console', ?)", [
        user.username,
        JSON.stringify({ unlock }),
      ])
      .catch(() => {});
    console.log(`✓ Đã đặt mật khẩu mới cho ${user.username}${unlock ? ' và mở khoá' : ''}. Đăng nhập lại trên dashboard.`);
    if (!user.is_active && !unlock) console.log('  Lưu ý: tài khoản này đang bị khoá; thêm --unlock để mở.');
  } finally {
    if (rl) rl.close();
    await db.end();
  }
}

main().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exitCode = 1;
});
