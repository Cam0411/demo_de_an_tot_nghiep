import { expect, test } from '@playwright/test';
import { fixtures, mockApi } from './mock-api.js';

// "Chỉ số TMĐT" page and the light / dark toggle. Today is frozen at 23/11/2026 10:00 (Vietnam).
const NOW = new Date('2026-11-23T03:00:00Z');

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

test('trang Chỉ số TMĐT: GMV, hoàn trả, huỷ, phễu, dòng tiền đều có số', async ({ page }) => {
  const { requests } = await mockApi(page);
  await page.goto('/#/commerce');
  await expect(page.getByRole('heading', { name: 'Chỉ số thương mại điện tử' })).toBeVisible();

  // kỳ đang xem và kỳ trước cùng độ dài
  const ranges = requests.filter((r) => r.path === 'analytics/commerce').map((r) => r.query);
  expect(ranges).toContainEqual({ from: '2026-10-25', to: '2026-11-23' });
  expect(ranges).toContainEqual({ from: '2026-09-25', to: '2026-10-24' });

  const kpi = (label) => page.locator('.kpi', { hasText: label }).locator('.kpi-value');
  await expect(kpi('GMV')).toHaveText(/tr ₫$/);
  await expect(kpi('Tỷ lệ hoàn trả')).toHaveText(/%$/);
  await expect(kpi('Tỷ lệ huỷ')).toHaveText(/%$/);
  await expect(page.locator('.kpi', { hasText: 'Tỷ lệ huỷ' }).locator('.delta')).toContainText('điểm %');

  // GMV = thuần + huỷ + hoàn trả (dữ liệu mẫu)
  const t = fixtures.commerce.totals;
  expect(t.net_revenue + t.cancelled_amount + t.returned_amount).toBe(t.gmv);

  await expect(page.locator('.gauge')).toHaveCount(4);
  await expect(page.getByTestId('gauge-Tỷ lệ hoàn trả')).toContainText('Tốt');
  await expect(page.getByTestId('week-hour-heat').locator('.heat-cell.peak')).toHaveCount(1);
  await expect(page.getByTestId('funnel').locator('li')).toHaveCount(5);
  await expect(page.locator('.recharts-treemap-depth-1').first()).toBeVisible();
  await expect(page.locator('.recharts-area').first()).toBeVisible();
  await expect(page.getByText('Tiền vào / doanh thu thuần')).toBeVisible();
});

test('nút giao diện Sáng / Tối đổi màu ngay và được nhớ sau khi tải lại', async ({ page }) => {
  await mockApi(page);
  await page.goto('/#/commerce');
  const html = page.locator('html');
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

  await page.getByRole('button', { name: '☾ Tối' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(bg).toBe('rgb(13, 13, 13)'); // after the 0.2 s colour transition

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: '☾ Tối' })).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: '☀ Sáng' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect.poll(bg).toBe('rgb(249, 249, 247)');

  // "Tự động" bỏ dấu, theo cài đặt máy
  await page.getByRole('button', { name: 'Tự động' }).click();
  await expect(html).not.toHaveAttribute('data-theme', /.+/);
});

test('ảnh chụp trang Chỉ số TMĐT khớp ảnh mẫu @screenshot', async ({ page }) => {
  await mockApi(page);
  await page.goto('/#/commerce');
  await expect(page.locator('.recharts-area').first()).toBeVisible();
  await expect(page.locator('.recharts-treemap-depth-1').first()).toBeVisible();
  await expect(page).toHaveScreenshot('commerce.png', { fullPage: true });
});
