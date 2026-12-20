import { describe, expect, it } from 'vitest';
import { canEndpoint } from '../auth.jsx';
import { describeBulk, describeEvent } from '../events.js';
import { fillCommerce } from '../pages/Commerce.jsx';

const ENDPOINTS = { payments: ['finance'], daily: ['sales', 'marketing', 'finance'] };

describe('canEndpoint', () => {
  it('needs any one of the listed domains; unknown endpoints are closed', () => {
    expect(canEndpoint(ENDPOINTS, ['finance'], 'payments')).toBe(true);
    expect(canEndpoint(ENDPOINTS, ['sales'], 'payments')).toBe(false);
    expect(canEndpoint(ENDPOINTS, ['marketing'], 'daily')).toBe(true);
    expect(canEndpoint(ENDPOINTS, ['sales'], 'nope')).toBe(false);
    expect(canEndpoint(undefined, undefined, 'daily')).toBe(false);
  });
});

describe('describeEvent', () => {
  it('new order is important and good', () => {
    const d = describeEvent({ table: 'stg_firebase_orders', op: 'insert', key: 'DTV-1', summary: { total_amount: 1000, status: 'pending' } });
    expect(d).toMatchObject({ title: 'Đơn mới DTV-1', tone: 'good', important: true });
  });
  it('order cancelled is critical', () => {
    const d = describeEvent({ table: 'stg_firebase_orders', op: 'update', key: 'DTV-1', summary: { status: 'cancelled', old_status: 'pending', payment_status: 'unpaid', old_payment_status: 'unpaid' } });
    expect(d.tone).toBe('critical');
    expect(d.detail).toContain('đã huỷ');
  });
  it('stock reaching zero is a stock-out alert', () => {
    const d = describeEvent({ table: 'stg_firebase_products', op: 'update', key: 'p1', summary: { name: 'Bình', stock: 0, old_stock: 3 } });
    expect(d).toMatchObject({ title: 'Hết hàng: Bình', important: true });
  });
  it('failed pipeline run and unknown tables', () => {
    expect(describeEvent({ table: 'ops_pipeline_runs', op: 'update', key: 'ga4/x', summary: { status: 'failed', error: 'boom' } })).toMatchObject({ tone: 'critical', detail: 'boom' });
    expect(describeEvent({ table: 'x', op: 'insert', key: 'k' }).title).toBe('x · insert');
  });
  it('bulk message sums per domain', () => {
    const d = describeBulk({ count: 40, by: [{ domain: 'sales', count: 30 }, { domain: 'sales', count: 5 }, { domain: 'finance', count: 5 }] });
    expect(d.title).toContain('40');
    expect(d.detail).toContain('Bán hàng: 35');
  });
});

describe('fillCommerce', () => {
  it('gives removed parts empty values and keeps the restricted list', () => {
    const c = fillCommerce({ basket: { units: 1 }, categories: [], restricted: ['totals', 'sepay'] });
    expect(c.totals).toEqual({});
    expect(c.sepay.by_day).toEqual([]);
    expect(c.basket.units).toBe(1);
    expect(c.restricted).toEqual(['totals', 'sepay']);
  });
});
