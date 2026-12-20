import { expect, test } from '@playwright/test';
import { fixtures, mockApi } from './mock-api.js';

// Freeze "today" at 23/11/2026 10:00 (Vietnam) so date presets and screenshots never drift.
const NOW = new Date('2026-11-23T03:00:00Z');

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

const lastRequest = (requests, path) => [...requests].reverse().find((r) => r.path === path);

test('mở trang tổng quan: KPI, biểu đồ và bảng đều có dữ liệu', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Tổng quan kinh doanh' })).toBeVisible();

  // mặc định 30 ngày: 25/10 → 23/11, và kỳ trước 25/09 → 24/10 để so sánh
  const orders = requests.filter((r) => r.path === 'analytics/orders/overview').map((r) => r.query);
  expect(orders).toContainEqual({ from: '2026-10-25', to: '2026-11-23' });
  expect(orders).toContainEqual({ from: '2026-09-25', to: '2026-10-24' });

  const kpi = (label) => page.locator('.kpi', { hasText: label }).locator('.kpi-value');
  await expect(kpi('Doanh thu')).toHaveText(/tr ₫$/);
  await expect(kpi('Đơn hàng')).toHaveText(/^\d[\d.]*$/);
  await expect(page.locator('.kpi .delta').first()).toContainText('so với kỳ trước');

  // biểu đồ được vẽ (SVG có đường / cột)
  await expect(page.locator('.recharts-line-curve')).toHaveCount(2);
  await expect(page.locator('.recharts-bar-rectangle').first()).toBeVisible();
  await expect(page.locator('table', { hasText: 'Nguồn / phương tiện' })).toContainText('google');
  await expect(page.getByText('Khớp đơn')).toBeVisible();
});

test('bấm bộ lọc 7 ngày / 90 ngày / Tháng này gửi đúng khoảng ngày', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/');
  await expect(page.locator('.recharts-line-curve')).toHaveCount(2);

  const cases = [
    ['7 ngày', { from: '2026-11-17', to: '2026-11-23' }],
    ['90 ngày', { from: '2026-08-26', to: '2026-11-23' }],
    ['Tháng này', { from: '2026-11-01', to: '2026-11-23' }],
  ];
  for (const [label, range] of cases) {
    await page.getByRole('button', { name: label }).click();
    await expect(page.getByRole('button', { name: label })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => lastRequest(requests, 'analytics/marketing')?.query).toEqual(range);
    await expect(page.locator('input[type="date"]').first()).toHaveValue(range.from);
  }
});

test('chọn ngày tùy ý bằng ô Từ / Đến', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/');
  await page.locator('label.date', { hasText: 'Từ' }).locator('input').fill('2026-11-10');
  const dailyRanges = () => requests.filter((r) => r.path === 'analytics/orders/overview').map((r) => r.query);
  await expect.poll(dailyRanges).toContainEqual({ from: '2026-11-10', to: '2026-11-23' }); // kỳ đang xem (14 ngày)
  await expect.poll(dailyRanges).toContainEqual({ from: '2026-10-27', to: '2026-11-09' }); // kỳ trước, cùng 14 ngày
  for (const label of ['7 ngày', '30 ngày', '90 ngày', 'Tháng này']) {
    await expect(page.getByRole('button', { name: label })).toHaveAttribute('aria-pressed', 'false');
  }
});

test('nút "Xem bảng" chuyển biểu đồ thành bảng số theo ngày', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await page.getByRole('button', { name: '7 ngày' }).click();
  await page.getByRole('button', { name: 'Xem bảng' }).click();
  const rows = page.locator('.table-wrap.tall tbody tr');
  await expect(rows).toHaveCount(7);
  await expect(rows.first()).toContainText('17/11');
  await page.getByRole('button', { name: 'Xem biểu đồ' }).click();
  await expect(page.locator('.recharts-line-curve')).toHaveCount(2);
});

test('rê chuột lên biểu đồ hiện tooltip', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  const card = page.locator('.card').filter({ hasText: 'Doanh thu đơn hàng và tiền vào tài khoản theo ngày' });
  const chart = card.locator('.recharts-wrapper').first();
  await chart.hover({ position: { x: 600, y: 150 } });
  await expect(page.locator('.tooltip')).toContainText('Ngày');
  await expect(page.locator('.tooltip')).toContainText('₫');
});

test('khối Đơn hàng: COD, chưa thanh toán, trạng thái, khách, khuyến mãi (từ stg_firebase_orders)', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/');
  await expect(page.getByTestId('tile-cod')).toContainText('187');
  await expect(page.getByTestId('tile-unpaid')).toContainText('66');
  await expect(page.getByTestId('order-status')).toContainText('Đã giao');
  await expect(page.getByTestId('order-status')).toContainText('Đã huỷ');
  await expect(page.getByTestId('unpaid').locator('tbody tr').first()).toContainText('DTV-');
  await expect(page.getByTestId('top-customers').locator('tbody tr').first()).toContainText('KH-');
  await expect(page.getByTestId('coupons')).toContainText('SALE1111');
  await expect(page.getByText('Nguồn: MySQL')).toBeVisible();
  // the order numbers come from the live staging table, for the chosen range
  expect(requests.some((r) => r.path === 'analytics/orders/overview' && r.query.from === '2026-10-25')).toBe(true);
});

test('biểu đồ tròn thanh toán và cohort khách hàng', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/');
  await expect(page.getByTestId('donut-method')).toContainText('COD');
  await expect(page.getByTestId('donut-pay-status')).toContainText('Chưa thanh toán');
  const cohort = page.getByTestId('cohort');
  await expect(cohort.locator('tbody tr')).toHaveCount(fixtures.customersCohort.cohorts.length);
  await expect(cohort.locator('tbody tr').first()).toContainText('09/2026');
  await expect(cohort.locator('thead')).toContainText('+2');
  expect(requests.some((r) => r.path === 'analytics/customers/cohort' && r.query.from === '2026-10-25')).toBe(true);
});

test('tác vụ đồng bộ xong thì trang tổng quan tự tải lại số liệu (không dùng cache)', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/');
  await expect(page.getByTestId('loaded-at')).toBeVisible();
  const before = requests.filter((r) => r.path === 'analytics/orders/overview').length;
  // what the admin page does when a job finishes (other tab: the storage event)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('dp:data-changed')));
  await expect.poll(() => requests.filter((r) => r.path === 'analytics/orders/overview').length).toBeGreaterThan(before);
});

test('API lỗi thì hiện thông báo, không trắng trang', async ({ page }) => {
  await mockApi(page, { failAnalytics: true });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Không tải được dữ liệu');
  await expect(page.getByRole('heading', { name: 'Tổng quan kinh doanh' })).toBeVisible();
});

test('ảnh chụp trang tổng quan khớp ảnh mẫu @screenshot', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await expect(page.locator('.recharts-line-curve')).toHaveCount(2);
  await expect(page.locator('.recharts-bar-rectangle').first()).toBeVisible();
  await expect(page).toHaveScreenshot('overview.png', { fullPage: true });
});
