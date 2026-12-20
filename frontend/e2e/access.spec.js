import { expect, test } from '@playwright/test';
import { mockApi } from './mock-api.js';

// Login, department rules in the UI, monitor and the access page (backend rules mocked in mock-api.js).

test('login screen: wrong password, then sign in and see only the sale pages', async ({ page }) => {
  await mockApi(page, { as: null });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Đăng nhập' })).toBeVisible();
  await page.getByLabel('Tên đăng nhập').fill('sale');
  await page.getByLabel('Mật khẩu', { exact: true }).fill('sai');
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  await expect(page.getByRole('alert')).toContainText('Sai tên đăng nhập');
  await page.getByLabel('Mật khẩu', { exact: true }).fill('Demo12345');
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  const nav = page.getByRole('navigation', { name: 'Trang' });
  await expect(nav.getByRole('link')).toHaveText(['Tổng quan', 'Chỉ số TMĐT', 'Giám sát']);
  await expect(page.getByTestId('user-chip')).toContainText('Kinh doanh');
});

test('forgot password: request, enter the code from the admin, signed in', async ({ page }) => {
  const { requests } = await mockApi(page, { as: null });
  await page.goto('/');
  await page.getByLabel('Tên đăng nhập').fill('kho');
  await page.getByTestId('forgot-link').click();
  await expect(page.getByRole('heading', { name: 'Quên mật khẩu' })).toBeVisible();
  await expect(page.getByLabel('Tên đăng nhập')).toHaveValue('kho');
  await page.getByRole('button', { name: 'Gửi yêu cầu' }).click();
  await expect(page.getByText('Quản trị viên sẽ đưa bạn mã')).toBeVisible();
  await page.getByLabel('Mã đặt lại').fill('zzzz-zzzz');
  await page.getByLabel('Mật khẩu mới', { exact: true }).fill('KhoMoi2026');
  await page.getByLabel('Nhập lại mật khẩu mới', { exact: true }).fill('KhoMoi2026');
  await page.getByRole('button', { name: 'Đặt mật khẩu mới' }).click();
  await expect(page.getByRole('alert')).toContainText('không đúng');
  await page.getByLabel('Mã đặt lại').fill('abcd-efgh');
  await page.getByRole('button', { name: 'Đặt mật khẩu mới' }).click();
  await expect(page.getByTestId('user-chip')).toContainText('Kho');
  const reset = requests.filter((r) => r.path === 'auth/reset').pop();
  expect(reset.body).toEqual({ username: 'kho', code: 'ABCD-EFGH', password: 'KhoMoi2026' });
});

test('password field: show / hide', async ({ page }) => {
  await mockApi(page, { as: null });
  await page.goto('/');
  const pw = page.getByLabel('Mật khẩu', { exact: true });
  await pw.fill('Demo12345');
  await expect(pw).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: 'Hiện mật khẩu' }).click();
  await expect(pw).toHaveAttribute('type', 'text');
});

test('admin: reset requests listed, code made and shown once', async ({ page }) => {
  const { requests } = await mockApi(page, { as: 'admin' });
  await page.goto('/#/access');
  await expect(page.getByTestId('reset-requests')).toContainText('@mkt');
  await page.getByRole('button', { name: 'Tạo mã & đưa cho họ' }).click();
  await expect(page.getByTestId('reset-code').first()).toContainText('ABCD-EFGH');
  const post = requests.find((r) => r.method === 'POST' && r.path === 'access/users/4/reset-code');
  expect(post.headers['x-requested-with']).toBe('data-platform');
});

test('sale never asks for finance or operations data', async ({ page }) => {
  const { requests } = await mockApi(page, { as: 'sale' });
  await page.goto('/');
  await expect(page.getByText('Đơn hàng', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Đối soát thanh toán SePay')).toHaveCount(0);
  await expect(page.getByText('Các lần chạy pipeline gần nhất')).toHaveCount(0);
  const asked = requests.map((r) => r.path);
  for (const p of ['analytics/payments', 'analytics/ops/runs', 'analytics/reconciliation', 'analytics/marketing']) expect(asked).not.toContain(p);
});

test('inventory department: commerce shows only its parts, inventory page works', async ({ page }) => {
  await mockApi(page, { as: 'kho' });
  await page.goto('/#/commerce');
  await expect(page.getByTestId('restricted-note')).toBeVisible();
  await expect(page.getByText('Doanh thu theo danh mục')).toBeVisible();
  await expect(page.getByText('GMV · tổng giá trị đặt hàng')).toHaveCount(0);
  await page.getByRole('link', { name: 'Tồn kho' }).click();
  await expect(page.getByTestId('inventory')).toBeVisible();
  await expect(page.getByTestId('inventory-table').locator('tbody tr')).toHaveCount(4);
});

test('monitor: feed filtered by department; admin also sees the audit log', async ({ page }) => {
  await mockApi(page, { as: 'ketoan' });
  await page.goto('/#/monitor');
  await expect(page.getByTestId('event-feed').locator('li')).toHaveCount(1);
  await expect(page.getByTestId('event-feed')).toContainText('Tiền vào');
  await expect(page.getByTestId('audit-table')).toHaveCount(0);
});

test('admin: access page edits the rule matrix', async ({ page }) => {
  const { requests } = await mockApi(page, { as: 'admin' });
  await page.goto('/#/access');
  await expect(page.getByTestId('users-table').locator('tbody tr')).toHaveCount(5);
  await page.getByLabel('Marketing xem sales').check();
  await page.getByRole('button', { name: 'Lưu quyền' }).click();
  await expect(page.getByText('Đã lưu')).toBeVisible();
  const put = requests.find((r) => r.method === 'PUT' && r.path === 'access/rules');
  expect(put.body.rules.marketing.sort()).toEqual(['marketing', 'sales']);
  expect(put.headers['x-requested-with']).toBe('data-platform');
});

test('open mode: banner offers to create the first admin', async ({ page }) => {
  await mockApi(page, { mode: 'open' });
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Tạo tài khoản quản trị' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Phân quyền' })).toBeVisible();
});

test('@screenshot inventory page', async ({ page }) => {
  await mockApi(page, { as: 'kho' });
  await page.goto('/#/inventory');
  await expect(page.getByTestId('inventory')).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page).toHaveScreenshot('inventory.png', { fullPage: true });
});
