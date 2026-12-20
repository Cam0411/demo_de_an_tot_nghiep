# Giả định cần xác nhận trước khi đưa vào dự án thật

Chưa có source code dự án gốc và file prompt bị cắt ở mục 7, nên dự án được dựng **độc lập**.
Mỗi giả định nằm ở chỗ dễ thay đổi (config / một file SQL).

## Đánh giá hiện trạng (mục 2 của prompt)

| Thành phần | Hiện trạng | Đã làm |
|---|---|---|
| Frontend | Không có trong phiên làm việc | Không đụng tới. Dashboard gọi API `/api/analytics/*` |
| Node.js backend | Không có | Module **drop-in** (`backend/src/modules/analytics`, mysql2), dùng lại middleware auth sẵn có |
| Database | **MySQL**, database `data_flow`, kết nối qua `MYSQL_*` (đã xác nhận) | Giữ nguyên MySQL; chỉ thêm bảng mới có tiền tố `raw_ stg_ fact_ mart_ ops_` |
| Python Data Engine, Airflow, 3 connector | Không có | Viết mới đầy đủ |
| Docker | Không dùng (theo yêu cầu) | venv + systemd/cron |
| GA4 credentials | File JSON service account | Đặt ở `data-engine/config/ga4-service-account.json` |

## Danh sách giả định

| # | Giả định | Nằm ở đâu | Nếu sai thì |
|---|---|---|---|
| 1 | MySQL **8.0.19+** (cần CTE, window function, CHECK, `INSERT ... AS new`) | `database/`, `transformations/sql/` | MySQL 5.7 / MariaDB: báo mình để chỉnh SQL |
| 2 | `data_flow` chưa có bảng trùng tên với 23 bảng mới | `database/migrations/` | Đổi tiền tố trước khi chạy migrate |
| 3 | Field Firestore của `orders`: `orderCode`, `userId`, `status`, `totalAmount`, `currency`, `paymentMethod`, `createdAt`, `updatedAt` (Timestamp) | `config/firebase_entities.yaml` | Sửa YAML; `--test-connection` liệt kê field không thấy trong document mẫu |
| 4 | Mọi lần cập nhật document đều đổi `updatedAt` | YAML `timestamp_field` | Không có field này → chỉ chạy được `--full-refresh` |
| 5 | Mã đơn trong nội dung chuyển khoản dạng `DH` + 4–20 ký tự | `SEPAY_ORDER_CODE_PATTERN` | Đổi regex (hoặc dùng "Cấu trúc mã thanh toán" của SePay → field `code`) |
| 6 | Webhook SePay xác thực bằng **HMAC-SHA256** | `SEPAY_WEBHOOK_AUTH_MODE` | Đặt `apikey` nếu webhook cấu hình API Key |
| 7 | Dùng SePay API v2 (`userapi.sepay.vn/v2/transactions`), ~2 request/giây | `SEPAY_API_BASE_URL`, `SEPAY_RATE_LIMIT_PER_SEC` | Chỉnh theo gói |
| 8 | Một đơn = một lần chuyển khoản đủ tiền | `20_fact_payments.sql` | Trả góp / chuyển nhiều lần sẽ hiện `amount_mismatch` |
| 9 | Trạng thái không tính doanh thu: `cancelled, canceled, refunded, failed` | `ORDER_EXCLUDED_STATUSES` | Đổi theo trạng thái thật |
| 10 | GA4 có event e-commerce chuẩn | `connectors/ga4/reports.py` | Connector kiểm tra metadata trước khi gọi; `setup_ga4` báo event còn thiếu |
| 11 | Một shop (`TENANT_ID`), mọi bảng có cột `tenant_id` | `.env` | Nhiều shop: `--tenant` |
| 12 | Múi giờ kinh doanh `Asia/Ho_Chi_Minh` (+07:00, không DST); DATETIME lưu UTC | `BUSINESS_TIMEZONE` | — |

## Cần bạn cung cấp để chạy thật

- `.env`: `MYSQL_*` (đã có), `GA4_PROPERTY_ID`, key GA4 trong `config/`.
- Firebase: Project ID + key (role **Cloud Datastore Viewer**), 1 document `orders` mẫu để chốt mapping.
- SePay: API token + secret key của webhook.
- Phần còn lại của prompt (mục 7 trở đi) nếu có yêu cầu khác.
