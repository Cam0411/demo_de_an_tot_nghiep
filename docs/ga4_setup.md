# Hướng dẫn set up & chạy thử GA4 (file JSON + MySQL)

Thời gian: ~15 phút. Bước 1–2 làm trên trình duyệt, bước 3 trở đi làm trên máy bạn.

> ⚠️ File JSON chứa **private key**. Không gửi qua chat/email, không commit lên git.
> `data-engine/config/*.json` và `.env` đã nằm trong `.gitignore` (chỉ file mẫu `.json.example` được commit).
> Lỡ lộ → vào Google Cloud xoá key đó, tạo key mới.

---

## Bước 1 — Google Cloud: bật API và lấy file JSON

Nếu đã có file JSON, chỉ cần làm 1.1 rồi sang Bước 2.

1.1. Mở https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com
→ chọn **đúng project** của service account (trường `project_id` trong file JSON) → **Enable**.

1.2. (Nếu chưa có file) **IAM & Admin → Service Accounts → Create service account** (ví dụ `ga4-reader`),
không cần gán role Google Cloud nào.

1.3. Vào service account → **Keys → Add key → Create new key → JSON** → file `.json` được tải về.

## Bước 2 — GA4: cấp quyền và lấy Property ID

2.1. Mở file JSON, chép giá trị `client_email` (dạng `...@<project>.iam.gserviceaccount.com`).
Lệnh ở Bước 4 cũng in ra email này.

2.2. https://analytics.google.com → **Admin** → **Property access management** → **+ → Add users**
→ dán email → role **Viewer** → **Add**.

2.3. **Admin → Property settings / Property details** → chép **Property ID** (dãy số, ví dụ `412345678`),
**không phải** Measurement ID `G-XXXXXXX`.

## Bước 3 — Cài môi trường

**macOS / Linux**
```bash
unzip data-platform.zip && cd data-platform/data-engine
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt
```

**Windows (PowerShell)**
```powershell
Expand-Archive data-platform.zip; cd data-platform\data-platform\data-engine
py -3.12 -m venv .venv
.venv\Scripts\Activate.ps1          # nếu bị chặn: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
pip install -r requirements-dev.txt
```

Các lệnh dưới chạy trong thư mục `data-engine` với venv đã activate.

## Bước 4 — Đặt file key vào `config/` và kiểm tra

**Đường dẫn chuẩn của key GA4:** `data-engine/config/ga4-service-account.json`

- Nếu `GOOGLE_APPLICATION_CREDENTIALS` trong `.env` **để trống**, chương trình tự dùng file này.
- Muốn để chỗ khác thì điền `GOOGLE_APPLICATION_CREDENTIALS=<đường dẫn>` (tuyệt đối, hoặc tương đối
  so với `data-engine/`, ví dụ `config/ga4-service-account.json`).
- `config/ga4-service-account.json.example` chỉ là mẫu cấu trúc file, không dùng được.

Cách 1 — để lệnh tự chép và ghi `.env`:
```bash
python -m scripts.setup_ga4 --credentials ~/Downloads/<ten-file>.json --property-id 412345678 --copy --write-env
```
(Windows: `--credentials C:\Users\<ban>\Downloads\<ten-file>.json`)

Cách 2 — tự chép file vào `config/ga4-service-account.json`, rồi:
```bash
python -m scripts.setup_ga4 --property-id 412345678 --write-env
```

Lệnh này: kiểm tra đúng là service account key (không in private key ra màn hình), in **email cần cấp quyền**,
chép key vào `config/` với quyền 600 (nếu `--copy`), ghi `GA4_PROPERTY_ID` và `GOOGLE_APPLICATION_CREDENTIALS`
vào `.env` ở thư mục gốc, rồi gọi thử GA4 API.

Kết quả mong đợi:
```
[1/4] Key file OK
[2/4] Add this email in GA4 > Admin > Property access management > + > Viewer:
      ga4-reader@shop-analytics.iam.gserviceaccount.com
[3/4] Key copied to .../data-engine/config/ga4-service-account.json (chmod 600)
[4/4] Testing the GA4 Data API ...
      Access OK: 300+ dimensions, 100+ metrics available
      Sessions last 7 days: 1234   (property time zone Asia/Ho_Chi_Minh, currency VND)
      report traffic    OK
      report events     OK
      report ecommerce  OK
```
Vừa cấp quyền ở Bước 2 mà báo "denied" → đợi 1–5 phút rồi chạy lại.

## Bước 5 — Chạy thử KHÔNG cần database (dry-run)

```bash
python -m connectors.ga4.connector --test-connection
python -m connectors.ga4.connector --dry-run --log-format text
python -m connectors.ga4.connector --start-date 2026-11-14 --end-date 2026-11-20 --reports traffic --dry-run --log-format text
```
Dry-run gọi GA4 thật, chuyển đổi dữ liệu, in mẫu, **không ghi gì vào MySQL**.

## Bước 6 — Chạy thật: ghi vào MySQL

### 6.1. Database và user

Dùng database `data_flow` hiện có. Nên tạo user riêng cho data engine (chạy bằng tài khoản quản trị MySQL):

```sql
CREATE DATABASE IF NOT EXISTS data_flow CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'data_engine'@'%' IDENTIFIED BY 'MatKhau@Manh:2026';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP ON data_flow.* TO 'data_engine'@'%';
```
(Dùng user sẵn có của dự án cũng được, miễn có các quyền trên với `data_flow`.)

### 6.2. Điền vào `.env` ở thư mục gốc `data-platform/`

Đúng các biến mà hàm `get_mysql_connection()` của bạn đang dùng:

```env
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=data_engine
MYSQL_PASSWORD=MatKhau@Manh:2026
MYSQL_DATABASE=data_flow
PII_HASH_SALT=<chuỗi ngẫu nhiên>
LOG_FORMAT=text
```

- Mật khẩu ghi **nguyên văn**: không ngoặc kép, không mã hoá, ký tự `@ : / & %` đều được.
- Sinh `PII_HASH_SALT` (mã hoá email/SĐT; GA4 không cần nhưng Firebase cần):
  `python -c "import secrets; print(secrets.token_hex(32))"`
- Code cũ dùng `get_mysql_connection()` vẫn chạy: hàm này có sẵn trong `data-engine/storage/mysql_connection.py`,
  dùng chung các biến trên.

### 6.3. Tạo bảng, kiểm tra, chạy

```bash
python -m scripts.migrate                          # tạo 23 bảng raw_/stg_/fact_/mart_/ops_ trong data_flow
python -m scripts.check_connections warehouse ga4
python -m connectors.ga4.connector --start-date 2026-11-01 --end-date 2026-11-20 --log-format text
python -m transformations.runner --start-date 2026-11-01 --end-date 2026-11-20
```

Migration chỉ **tạo bảng mới** (`CREATE TABLE IF NOT EXISTS`), không sửa/xoá bảng sẵn có trong `data_flow`.
Nếu database đã có bảng trùng tên (ví dụ `fact_orders`), báo mình để đổi tên trước.

### 6.4. Xem dữ liệu

```sql
SELECT report_date, SUM(sessions) AS sessions, SUM(new_users) AS new_users
FROM stg_ga4_traffic GROUP BY report_date ORDER BY report_date;

SELECT session_source, session_medium, SUM(sessions) AS sessions, SUM(purchases) AS purchases
FROM mart_marketing_channel_daily GROUP BY session_source, session_medium ORDER BY sessions DESC LIMIT 10;

SELECT status, records_loaded, error_message, started_at FROM ops_pipeline_runs ORDER BY started_at DESC LIMIT 5;
```
Thời gian trong các bảng là **UTC** (`started_at`, `loaded_at`...); các cột ngày (`report_date`, `business_date`)
là ngày theo giờ Việt Nam.

So với GA4 UI (Reports → Acquisition → Traffic acquisition, cùng khoảng ngày): số session phải khớp.
1–2 ngày gần nhất có thể lệch nhẹ (GA4 còn xử lý) — lần chạy sau tự cập nhật nhờ lookback.
Chạy lại cùng khoảng ngày bao nhiêu lần cũng không trùng dữ liệu.

## Lỗi thường gặp

| Thông báo | Cách sửa |
|---|---|
| `This is the template file` | Bạn trỏ vào file `.json.example`. Dùng file key thật |
| `Not a service-account key ... OAuth client file` | Tải nhầm OAuth client. Làm lại Bước 1.3 |
| `'G-...' is a Measurement ID` | Dùng Property ID dạng số (Bước 2.3) |
| `Google Analytics Data API is not enabled` | Bước 1.1, đợi 1–2 phút |
| `GA4 denied access ... Property access management` | Chưa thêm email (Bước 2.2), sai property, hoặc mới thêm — đợi vài phút |
| `Google rejected the service-account key` | Key bị xoá/vô hiệu hoá hoặc giờ máy sai. Tạo key mới, đồng bộ giờ |
| `File not found: .../config/ga4-service-account.json` | Chưa đặt key vào `config/` và `GOOGLE_APPLICATION_CREDENTIALS` để trống |
| `Missing required configuration: MYSQL_USER` | Điền `.env` ở thư mục gốc (Bước 6.2) |
| `Access denied for user` | Sai user/mật khẩu, hoặc user không được phép đăng nhập từ host này (`'user'@'%'`) |
| `Unknown database 'data_flow'` | Tạo database (Bước 6.1) hoặc sửa `MYSQL_DATABASE` |
| `'cryptography' package is required` | `pip install -r requirements.txt` (cần cho xác thực mặc định của MySQL 8) |
| `Table ... not found. Did you run scripts.migrate` | Chạy `python -m scripts.migrate` |
| `optional GA4 metrics dropped` (cảnh báo) | Property chưa có dữ liệu e-commerce; cột doanh thu GA4 để trống — bình thường |
