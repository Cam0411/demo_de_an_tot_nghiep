# BigQuery + Dashboard

```
GA4 ─┐                                             ┌─ python -m scripts.sync_bigquery ─→ BigQuery data_flow ─→ Node API ─→ React dashboard
Firebase ┼─→ connectors ─→ MySQL raw/stg/fact/mart ─┤                                      (Looker Studio cũng đọc được)
SePay ┘                                            └─ (giữ nguyên: quality, reconciliation, webhook)
```

MySQL vẫn là nơi lưu chính. Bước mới chỉ **đọc MySQL rồi chép sang BigQuery**. Dashboard đọc từ BigQuery.

## 1. Chuẩn bị Google Cloud (làm một lần)

**Không cần thêm gì vào `.env`.** Mặc định code dùng key `data-engine/config/ga4-service-account.json`
và lấy `project_id` trong key đó (hiện tại là `alert-nimbus-484012-j6`). Dataset tên `data_flow`,
vị trí `asia-southeast1` (Singapore); dataset được tự tạo ở lần đồng bộ đầu tiên.

Trong Google Cloud Console, chọn project `alert-nimbus-484012-j6`:

1. **APIs & Services → Library → BigQuery API → Enable.**
2. **IAM & Admin → IAM → Grant access**: thêm service account
   `thuan-phat-data@alert-nimbus-484012-j6.iam.gserviceaccount.com` với 2 role:
   - `BigQuery Data Editor` (tạo dataset/bảng, ghi dữ liệu)
   - `BigQuery Job User` (chạy load job và truy vấn)

Muốn dùng project/key khác thì đặt biến môi trường khi chạy (không bắt buộc):
`BQ_PROJECT_ID`, `BQ_DATASET`, `BQ_LOCATION`, `BQ_CREDENTIALS`.

## 2. Đẩy dữ liệu lên BigQuery

```powershell
cd E:\data-platform\data-platform\data-engine
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt                       # thêm google-cloud-bigquery

python -m scripts.sync_bigquery --test-connection     # kiểm tra key, quyền, dataset
python -m scripts.sync_bigquery --full                # lần đầu: chép toàn bộ
python -m scripts.sync_bigquery                       # các lần sau: 3 ngày gần nhất
python -m scripts.sync_bigquery --start-date 2026-11-01 --end-date 2026-11-20   # gửi lại 1 khoảng
python -m scripts.sync_bigquery --tables mart_daily_business,fact_orders        # vài bảng
python -m scripts.sync_bigquery --dry-run             # chỉ đếm, không ghi
```

`python -m scripts.run_all` giờ chạy thêm bước BigQuery ở cuối (`--skip bigquery` để bỏ qua).
`python -m scripts.check_connections` có thêm dòng `bigquery`.

### Bảng nào được chép, chép thế nào

| Nhóm | Bảng | Cách chép |
|---|---|---|
| GA4 | `stg_ga4_traffic`, `stg_ga4_events`, `stg_ga4_ecommerce`, `fact_ga4_traffic_daily` | Theo cửa sổ ngày (`report_date`), bảng chia partition theo ngày |
| Firebase | `stg_firebase_orders`, `_order_items`, `_products`, `_transactions`, `_documents` (JSON) | Thay cả bảng mỗi lần |
| SePay | `stg_sepay_transactions`, `fact_payments` | Thay cả bảng |
| Mart | `mart_daily_business`, `mart_marketing_channel_daily`, `mart_payment_daily` | Theo cửa sổ ngày (`business_date`) |
| Vận hành | `ops_pipeline_runs`, `ops_data_quality_results`, `ops_reconciliation_results` | Thay cả bảng |
| Raw | `raw_*` | Mặc định **không** chép (lớn, chỉ append). Bật bằng `BQ_SYNC_INCLUDE_RAW=true` |

- Mỗi bảng được nạp vào bảng tạm `<tên>__sync_tmp`, rồi thay dữ liệu trong **một transaction BigQuery**
  (DELETE + INSERT). Dashboard không bao giờ thấy bảng trống hoặc ghi dở. Chạy lại nhiều lần không sinh trùng.
- Kiểu dữ liệu lấy từ MySQL: DATETIME (UTC) → TIMESTAMP, TINYINT(1) → BOOL, DECIMAL → NUMERIC (giữ chính xác tiền),
  JSON → JSON. Cột thêm mới ở MySQL sẽ tự được thêm vào BigQuery. Mỗi dòng có thêm cột `_synced_at`.
- Mỗi lần đồng bộ được ghi vào `ops_pipeline_runs` với `source = 'bigquery'`, nên cũng hiện trên dashboard.

### Lịch chạy

- **Airflow**: DAG `bigquery_sync` tự chạy mỗi khi `warehouse_build` dựng lại mart (Asset trigger).
  Trigger tay với `start_date`/`end_date` để gửi lại một khoảng.
- **Task Scheduler (Windows)**: thêm job như các job khác trong `note_chay_script`:
  `Add-Job "BigQuery sync" "scripts.sync_bigquery" (Every 60 "00:55")`
- **cron**: dòng `55 * * * * $R scripts.sync_bigquery` đã có trong `infrastructure/cron/crontab.example`.

## 3. Dashboard

```powershell
cd E:\data-platform\data-platform\frontend
npm install
npm run build                       # tạo frontend\dist

cd ..\backend
npm install
npm start                           # http://localhost:4100  (API + dashboard)
```

Khi sửa giao diện: chạy `npm start` trong `backend`, rồi `npm run dev` trong `frontend`
(http://localhost:5173). Vite chuyển `/api` sang cổng 4100.

- Mặc định server chỉ nhận truy cập từ chính máy đó (localhost). Muốn mở cho máy khác thì đặt biến môi trường
  `ANALYTICS_API_KEY` khi chạy server. Client phải gửi header `x-api-key`; nếu dùng `npm run dev` thì truyền cùng
  biến đó cho Vite, proxy sẽ tự gắn key.
- `ANALYTICS_SOURCE=mysql npm start` sẽ đọc thẳng MySQL (cùng giao diện, dùng `MYSQL_*` trong `.env`).
- Đưa vào backend Node có sẵn: `mountAnalytics(app, { bigquery: true, authenticate: middlewareCuaBan })`.

API (GET, `from`/`to` dạng `YYYY-MM-DD`, tối đa 366 ngày):

| Endpoint | Nguồn dữ liệu (BigQuery) |
|---|---|
| `/api/analytics/daily` | `mart_daily_business` |
| `/api/analytics/marketing` | `mart_marketing_channel_daily` |
| `/api/analytics/payments` | `mart_payment_daily` |
| `/api/analytics/products/top?limit=10` | `stg_firebase_order_items` + `fact_orders` |
| `/api/analytics/orders/breakdown` | `fact_orders` (trạng thái × phương thức thanh toán) |
| `/api/analytics/reconciliation` | `ops_reconciliation_results` |
| `/api/analytics/ops/runs`, `/ops/quality`, `/sync-status` | `ops_*`, `_synced_at` |

Dashboard gồm: 6 KPI (doanh thu, số đơn, giá trị đơn trung bình, tiền vào SePay, phiên GA4, tỉ lệ chuyển đổi;
có so sánh với kỳ trước), biểu đồ doanh thu và tiền vào theo ngày (có chế độ bảng), số đơn và số phiên theo ngày,
bảng kênh marketing, top 10 sản phẩm, trạng thái đơn, đối soát SePay, chất lượng dữ liệu, và lịch sử chạy pipeline.
Hỗ trợ chế độ sáng/tối theo hệ điều hành.

## 4. Trang "Quản trị dữ liệu" (http://localhost:4100/#/admin)

**Trạng thái dữ liệu**
- Bốn thẻ GA4 / Firebase / SePay / BigQuery, mỗi thẻ có trạng thái *Bình thường / Cảnh báo / Lỗi*, ngày dữ liệu mới nhất,
  lần chạy thành công gần nhất, và danh sách thực thể (bấm "Xem … thực thể").
- Quy tắc đánh giá (`backend/src/modules/admin/status.service.js`, có thể chỉnh):

| Nguồn | Lỗi | Cảnh báo |
|---|---|---|
| Mọi nguồn | Lần chạy gần nhất của một thực thể bị lỗi | Chưa chạy trong 30 ngày · kẹt "running" hơn 2 giờ |
| GA4 | — | Lần chạy thành công cách đây hơn 30 giờ · dữ liệu cũ hơn 2 ngày |
| Firebase | — | Lần chạy thành công cách đây hơn 3 giờ |
| SePay | — | Lần chạy thành công cách đây hơn 2 giờ |
| BigQuery | Không truy vấn được (thiếu quyền, sai project…) | Đồng bộ cách đây hơn 3 giờ · bảng khác số dòng với MySQL |

- **So sánh MySQL ↔ BigQuery**: số dòng từng bảng ở hai nơi, chênh lệch và thời điểm đồng bộ. Các bảng `ops_*` thay đổi
  sau mỗi lần chạy, nên lệch vài dòng là bình thường cho tới lần đồng bộ sau.
- Trạng thái lấy từ MySQL (`MYSQL_*` trong `.env`) và BigQuery. Nếu một bên không kết nối được, trang vẫn hiện bên còn lại
  kèm lý do.

**Chạy đồng bộ**
- Có 6 tác vụ: đẩy lên BigQuery (có tuỳ chọn *Chép toàn bộ*), dựng lại fact & mart, kéo GA4, kéo Firebase, kéo SePay,
  và chạy toàn bộ pipeline. Chọn Từ/Đến để chạy một khoảng ngày; bỏ trống để chạy mặc định.
- Tác vụ chạy chính lệnh `python -m …` của data-engine, bằng Python trong `data-engine\.venv`. Nhật ký hiện trực tiếp
  trong khung "Tiến trình". Mỗi lúc chỉ chạy một tác vụ. "Chạy toàn bộ pipeline" và "Chép toàn bộ" cần bấm xác nhận
  lần hai.
- Lịch sử 20 tác vụ gần nhất được giữ trong bộ nhớ của server, nên sẽ mất khi khởi động lại. Kết quả của từng lần chạy
  vẫn được ghi trong `ops_pipeline_runs`.

**Bảo mật**: các API này chạy lệnh trên máy chủ.
- Mặc định chỉ máy chạy server truy cập được (localhost). Nếu đặt `ANALYTICS_API_KEY` thì ai có key cũng chạy được tác vụ.
- Yêu cầu chạy tác vụ bắt buộc có header `X-Requested-With: data-platform`, nên một trang web lạ mở trong cùng trình
  duyệt không gửi lệnh thay bạn được.
- Tắt hẳn trang quản trị: `ANALYTICS_ADMIN_DISABLED=1`.
- Python của data-engine được tìm ở `data-engine\.venv\Scripts\python.exe`. Nếu đặt chỗ khác, dùng `DATA_ENGINE_PYTHON`.

Khi nhúng vào backend có sẵn:
`mountAdmin(app, { mysqlPool, bigquery: createQueryRunner(), authenticate: authAdmin })`
(`createQueryRunner` nằm trong `modules/analytics/analytics.bigquery.js`).

## 5. Test frontend

```powershell
cd E:\data-platform\data-platform\frontend
npm install

npm test                    # Vitest: hàm tính KPI, so với kỳ trước, gom nhóm, định dạng số/ngày (21 test, < 1 giây)

npm run e2e:install         # lần đầu: tải Chromium cho Playwright
npm run e2e:update          # lần đầu trên máy này: tạo ảnh mẫu
npm run e2e                 # 15 test: mở trang, bấm bộ lọc, Xem bảng, tooltip, lỗi API, trang quản trị, so ảnh
npx playwright show-report  # xem báo cáo; khi lệch ảnh có ảnh "trước / sau / khác biệt"
```

- Test e2e **không cần backend, MySQL hay BigQuery**. API được giả lập bằng dữ liệu cố định trong `e2e/fixtures/*.json`,
  và đồng hồ được đặt cố định 23/11/2026 10:00 (giờ Việt Nam), nên ảnh chụp không thay đổi theo ngày.
- Ảnh mẫu khác nhau theo hệ điều hành, vì font hiển thị khác nhau. Gói có sẵn ảnh mẫu cho Linux (`*-linux.png`, dùng cho
  CI); trên Windows cần chạy `npm run e2e:update` một lần để tạo `*-win32.png`. Sau khi cố ý sửa giao diện, chạy lại
  `npm run e2e:update` rồi commit ảnh mới.
- Ảnh được chụp cho cả chế độ sáng và tối. Ngưỡng cho phép lệch là 1% điểm ảnh. Ví dụ: đổi màu đường biểu đồ làm lệch
  khoảng 3% điểm ảnh, nên test báo lỗi.

## 6. Xử lý sự cố

| Lỗi | Cách xử lý |
|---|---|
| `403 Access Denied ... bigquery.datasets.create` / `jobs.create` | Thiếu role ở bước 1.2 |
| `BigQuery API has not been used in project ...` | Chưa bật API ở bước 1.1 |
| `Table ... not found` trên dashboard | Chưa chạy `python -m scripts.sync_bigquery --full` |
| `BigQuery key file not found` | Key không nằm ở `data-engine/config/ga4-service-account.json` (hoặc đặt `BQ_CREDENTIALS`) |
| Dashboard báo lỗi tải dữ liệu | Xem log của `npm start` trong `backend` (dòng `[analytics]`) |
| Trang quản trị: "Python of data-engine not found" | Chưa có `data-engine\.venv` (bước tạo venv), hoặc đặt `DATA_ENGINE_PYTHON` |
| Trang quản trị: tác vụ lỗi | Đọc khung "Tiến trình": đó chính là output của lệnh Python |
| Playwright: `Executable doesn't exist` | Chạy `npm run e2e:install` |
| Playwright: `A snapshot doesn't exist` | Lần đầu trên máy này: `npm run e2e:update` |

## 7. Test backend & data-engine

```bash
pytest tests/unit/test_bigquery_sync.py                       # không cần mạng
# Tích hợp: MySQL test + BigQuery emulator (github.com/goccy/bigquery-emulator)
bigquery-emulator --project=test-project --port=9050 &
TEST_WAREHOUSE_DSN=... BQ_TEST_ENDPOINT=http://127.0.0.1:9050 pytest tests/integration/test_bigquery_sync.py
cd backend && npm test                                        # 17 test: API, BigQuery, quản trị (job + trạng thái)
```
