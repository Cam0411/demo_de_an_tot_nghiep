import { expect, test } from '@playwright/test';
import { fixtures, mockApi } from './mock-api.js';

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-23T03:00:00Z'));
});

test('chuyển sang trang Quản trị dữ liệu từ thanh điều hướng', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await page.getByRole('navigation').getByRole('link', { name: 'Quản trị dữ liệu' }).click();
  await expect(page).toHaveURL(/#\/admin$/);
  await expect(page.getByRole('heading', { name: 'Quản trị dữ liệu' })).toBeVisible();
  await page.getByRole('navigation').getByRole('link', { name: 'Tổng quan' }).click();
  await expect(page.getByRole('heading', { name: 'Tổng quan kinh doanh' })).toBeVisible();
});

test('trạng thái dữ liệu: 4 nguồn, so sánh từng bảng MySQL ↔ BigQuery', async ({ page }) => {
  await mockApi(page);
  await page.goto('/#/admin');
  await expect(page.getByTestId('overall')).toContainText('Tất cả nguồn dữ liệu bình thường');
  for (const s of ['ga4', 'firebase', 'sepay', 'bigquery']) {
    await expect(page.getByTestId(`source-${s}`)).toContainText('Bình thường');
  }
  const rows = page.getByTestId('tables').locator('tbody tr');
  await expect(rows).toHaveCount(fixtures.adminStatus.tables.length);
  await expect(rows.filter({ hasText: 'mart_daily_business' })).toContainText('Khớp');
});

test('collection Firebase: dạng typed / chỉ JSON, field PII được đánh dấu', async ({ page }) => {
  await mockApi(page);
  await page.goto('/#/admin');
  const t = page.getByTestId('firebase-collections');
  await expect(t.locator('tbody tr').filter({ hasText: 'customers' })).toContainText('Bảng typed');
  await expect(t.locator('tbody tr').filter({ hasText: 'promotions' }).first()).toContainText('Chỉ JSON');
  await expect(t.locator('tbody tr').filter({ hasText: 'customers' })).toContainText('🔒 email');
});

test('lịch chạy tự động: tạo lịch mỗi 15 phút, tắt lịch, xoá cần bấm hai lần', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/#/admin');
  const table = page.getByTestId('schedules');
  await expect(table).toContainText('Hằng ngày 07:00');

  await page.getByTestId('schedule-add').click();
  const form = page.getByTestId('schedule-form');
  await form.getByRole('button', { name: 'Mỗi 15 phút' }).click();
  await form.getByRole('button', { name: 'Tạo lịch' }).click();
  await expect(table).toContainText('Mỗi 15 phút');
  const post = requests.find((r) => r.method === 'POST' && r.path === 'admin/schedules');
  expect(post.headers['x-requested-with']).toBe('data-platform');

  await page.getByLabel('Bật lịch Toàn bộ pipeline 7h sáng').click();
  await expect.poll(() => requests.some((r) => r.method === 'PUT' && r.path === 'admin/schedules/1')).toBe(true);

  const row = table.locator('tbody tr').filter({ hasText: 'Firebase mỗi 15 phút' });
  await row.getByRole('button', { name: 'Xoá' }).click();
  await row.getByRole('button', { name: 'Bấm lần nữa để xoá' }).click();
  await expect(table).not.toContainText('Firebase mỗi 15 phút');
});

test('cảnh báo hiển thị khi một nguồn lỗi hoặc bảng bị lệch', async ({ page }) => {
  await mockApi(page);
  const broken = structuredClone(fixtures.adminStatus);
  broken.overall = 'error';
  const sepay = broken.sources.find((s) => s.source === 'sepay');
  Object.assign(sepay, { status: 'error', messages: ['Lần chạy gần nhất của transactions bị lỗi: 401 Unauthorized'] });
  Object.assign(broken.tables.find((t) => t.table === 'fact_orders'), { bigqueryRows: 860, difference: -10, state: 'diff' });
  await page.route('**/api/admin/status', (route) => route.fulfill({ json: { data: broken } }));

  await page.goto('/#/admin');
  await expect(page.getByTestId('overall')).toContainText('Có lỗi cần xử lý');
  await expect(page.getByTestId('source-sepay')).toContainText('401 Unauthorized');
  await expect(page.getByTestId('tables').locator('tr', { hasText: 'fact_orders' })).toContainText('Lệch');
  await expect(page.getByTestId('tables').locator('tr', { hasText: 'fact_orders' })).toContainText('-10');
});

test('chạy đồng bộ: chọn tác vụ + ngày, xem nhật ký tới khi xong', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/#/admin');
  await page.getByLabel(/Dựng lại fact & mart/).check();
  await page.getByLabel('Từ ngày').fill('2026-11-01');
  await page.getByLabel('Đến ngày').fill('2026-11-22');
  await page.locator('.card', { hasText: 'Chạy đồng bộ dữ liệu' }).getByRole('button', { name: 'Chạy ngay' }).click();

  const post = requests.find((r) => r.method === 'POST');
  expect(post.path).toBe('admin/jobs');
  expect(post.headers['x-requested-with']).toBe('data-platform');

  const log = page.getByTestId('job-log');
  await expect(log).toContainText('Thành công', { timeout: 10_000 });
  await expect(log).toContainText('40_mart_daily_business');
  await expect(log).toContainText('--start-date 2026-11-01 --end-date 2026-11-22');
  // the log is appended from the "since" cursor: no line twice
  await expect(log.locator('pre')).toHaveText(/^10_fact_orders[^\n]*\n20_fact_payments[^\n]*\n40_mart_daily_business/);
  await expect(page.locator('.card', { hasText: 'Lịch sử tác vụ' })).toContainText('Dựng lại fact & mart (MySQL)');
  // MySQL dashboard in the mocks: the push to BigQuery is off by default, and only offered for data jobs
  expect(post.body.pushBigQuery).toBe(false);
});

test('chạy toàn bộ pipeline cần bấm xác nhận lần hai; chỉ chọn một đầu ngày thì không cho chạy', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/#/admin');
  await page.getByLabel(/Chạy toàn bộ pipeline/).check();
  await page.locator('.card', { hasText: 'Chạy đồng bộ dữ liệu' }).getByRole('button', { name: 'Chạy ngay' }).click();
  await expect(page.getByRole('button', { name: 'Bấm lần nữa để xác nhận' })).toBeVisible();
  expect(requests.some((r) => r.method === 'POST')).toBe(false);
  await page.getByRole('button', { name: 'Huỷ' }).click();

  await page.getByLabel('Từ ngày').fill('2026-11-01');
  await expect(page.getByText('Chọn đủ cả "Từ" và "Đến"')).toBeVisible();
  await expect(page.locator('.card', { hasText: 'Chạy đồng bộ dữ liệu' }).getByRole('button', { name: 'Chạy ngay' })).toBeDisabled();
});

test('ảnh chụp trang quản trị khớp ảnh mẫu @screenshot', async ({ page }) => {
  await mockApi(page);
  await page.goto('/#/admin');
  await expect(page.getByTestId('tables').locator('tbody tr')).toHaveCount(fixtures.adminStatus.tables.length);
  await expect(page).toHaveScreenshot('admin.png', { fullPage: true });
});
