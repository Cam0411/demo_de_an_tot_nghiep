# Triển khai & vận hành (venv, không Docker)

## 1. Cài đặt trên server (Ubuntu)

```bash
sudo useradd --system --create-home --home-dir /opt/data-platform dataplatform
sudo -u dataplatform git clone <repo> /opt/data-platform      # hoặc giải nén file zip
cd /opt/data-platform
sudo -u dataplatform make venv                               # data-engine/.venv
sudo -u dataplatform make airflow-venv                       # .venv-airflow (nếu dùng Airflow)

sudo mkdir -p /etc/data-platform /var/log/data-platform
sudo cp .env.example /etc/data-platform/data-platform.env    # điền giá trị thật
cat infrastructure/systemd/data-platform.env.example | sudo tee -a /etc/data-platform/data-platform.env
sudo chown -R dataplatform /etc/data-platform /var/log/data-platform && sudo chmod 600 /etc/data-platform/data-platform.env

cd data-engine
sudo -u dataplatform DATA_PLATFORM_ENV_FILE=/etc/data-platform/data-platform.env .venv/bin/python -m scripts.migrate   # tạo bảng trong MYSQL_DATABASE
sudo -u dataplatform DATA_PLATFORM_ENV_FILE=/etc/data-platform/data-platform.env .venv/bin/python -m scripts.check_connections
```

Ứng dụng đọc file env qua biến `DATA_PLATFORM_ENV_FILE` (hoặc `.env` ở gốc dự án), systemd đọc qua `EnvironmentFile=`.

## 2. Webhook SePay

```bash
sudo cp infrastructure/systemd/sepay-webhook.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now sepay-webhook
curl -s localhost:8090/healthz
```
Cấu hình reverse proxy HTTPS (xem `docs/security.md`), rồi trên my.sepay.vn tạo webhook trỏ về
`https://<domain>/webhooks/sepay`, chọn xác thực HMAC-SHA256 và chép secret vào `SEPAY_WEBHOOK_SECRET`.

## 3. Lập lịch — chọn MỘT trong hai

**A. Airflow (khuyến nghị khi có nhiều nguồn / cần UI, retry, backfill):**

```bash
# Tạo database 'airflow' RIÊNG trong MySQL (không dùng data_flow); cần: sudo apt install pkg-config libmysqlclient-dev
#   CREATE DATABASE airflow CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
#   CREATE USER 'airflow'@'localhost' IDENTIFIED BY '...'; GRANT ALL ON airflow.* TO 'airflow'@'localhost';
# (lệnh dưới source file env bằng bash: mật khẩu user 'airflow' tránh ký tự & $ ; hoặc export biến thủ công)
sudo -u dataplatform bash -c 'set -a; . /etc/data-platform/data-platform.env; set +a; .venv-airflow/bin/airflow db migrate'
sudo cp infrastructure/systemd/airflow-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now airflow-scheduler airflow-dag-processor airflow-api-server airflow-triggerer
```
Local/dev: `make airflow` (chế độ `standalone`, SQLite — không dùng cho production).

**B. Cron (shop nhỏ, không cần Airflow):** `infrastructure/cron/crontab.example` + `run.sh`
(chạy trong venv, `flock` chống chạy chồng).

## 4. Backfill / chạy lại

```bash
cd data-engine && source .venv/bin/activate
export DATA_PLATFORM_ENV_FILE=/etc/data-platform/data-platform.env

python -m connectors.ga4.connector --start-date 2026-01-01 --end-date 2026-11-20
python -m connectors.firebase.connector --all --start-date 2026-01-01 --end-date 2026-11-20
python -m connectors.sepay.connector --mode backfill --start-date 2026-01-01 --end-date 2026-11-20
python -m transformations.runner --start-date 2026-01-01 --end-date 2026-11-20
```
Hoặc trên Airflow: Trigger DAG → điền `start_date`, `end_date`.
Chạy lại cùng khoảng ngày luôn an toàn (không trùng dữ liệu). Backfill không làm thay đổi checkpoint incremental.
Luôn thử `--dry-run` trước với khoảng lớn: extract + transform, in mẫu, không ghi gì.

Phát hiện document bị xoá ở Firestore: `python -m connectors.firebase.connector --collection orders --full-refresh` (nên chạy hằng tuần).

## 5. Giám sát

```sql
-- Lần chạy gần nhất mỗi nguồn (thời gian UTC)
SELECT source, entity, status, records_loaded, error_message, started_at FROM (
  SELECT r.*, ROW_NUMBER() OVER (PARTITION BY source, entity ORDER BY started_at DESC) rn FROM ops_pipeline_runs r) x
WHERE rn = 1;

-- Kết quả mới nhất của từng luật chất lượng
SELECT rule_name, severity, passed, observed, threshold, checked_at FROM (
  SELECT q.*, ROW_NUMBER() OVER (PARTITION BY rule_name ORDER BY checked_at DESC) rn FROM ops_data_quality_results q) x
WHERE rn = 1;

-- Đối soát lệch
SELECT * FROM ops_reconciliation_results WHERE status <> 'ok' ORDER BY checked_at DESC LIMIT 50;
```
Các truy vấn này cũng có qua API: `/api/analytics/ops/runs`, `/ops/quality`, `/reconciliation`.

Luật chất lượng có sẵn: GA4 thiếu ngày, metric âm; SePay số tiền ≤ 0, nghi trùng, webhook bị lỡ, độ tươi dữ liệu;
đơn thiếu tiền / thiếu `created_at`; tỉ lệ tiền vào không ghép được > 20%; pipeline fail trong 24h.
Luật của nguồn chưa có dữ liệu được bỏ qua (không báo lỗi giả khi mới kết nối một phần).

## 6. Thêm migration

Không sửa file migration đã chạy (script phát hiện checksum thay đổi và dừng). Tạo file mới
`database/migrations/004_*.sql` rồi `make migrate`. MySQL tự commit lệnh DDL nên một file lỗi giữa chừng có thể
đã tạo một phần bảng: mọi lệnh dùng `IF NOT EXISTS`, sửa lỗi rồi chạy lại là được.

## 7. Xử lý sự cố

| Triệu chứng | Nguyên nhân thường gặp | Cách xử lý |
|---|---|---|
| `Configuration error: Missing required configuration: X` (exit 2) | Thiếu biến env | Bổ sung vào file env |
| `Access denied for user` / `Unknown database` | Sai `MYSQL_*` hoặc thiếu quyền | Kiểm tra `.env`, `GRANT` (xem `docs/ga4_setup.md` 6.1) |
| `Recursive query aborted after N iterations` | Khoảng ngày quá dài cho CTE | Session đã đặt `cte_max_recursion_depth=100000`; chia nhỏ khoảng ngày |
| GA4 `ConnectorAuthError ... Add the service account` | Service account chưa có quyền property | GA4 Admin → Property access management → thêm email SA (Viewer) |
| GA4 `required metrics unusable` | Property không có metric / không tương thích | Xem `--test-connection`; sửa `connectors/ga4/reports.py` |
| GA4 cảnh báo `optional GA4 metrics dropped` | Metric e-commerce chưa bật | Bình thường; cột tương ứng = NULL, lý do ghi ở `source_metadata` |
| Firestore `needs an index` | Truy vấn cần index | Mở link trong thông báo lỗi để tạo index |
| Firestore không lấy được document nào | Sai `timestamp_field` / `timestamp_type` | `--test-connection` liệt kê field thiếu; sửa YAML |
| `PII_HASH_SALT must be set` | Chưa đặt salt | Sinh salt, thêm vào env |
| Webhook trả 401 | Sai secret / lệch giờ server > 5 phút / sai chế độ | Kiểm tra `SEPAY_WEBHOOK_*`, đồng bộ giờ (chrony) |
| Webhook trả 500 | DB không ghi được | Xem log `journalctl -u sepay-webhook`; SePay sẽ tự gửi lại |
| Nhiều `order_not_found` | Regex mã đơn sai / đơn chưa đồng bộ | Kiểm tra `SEPAY_ORDER_CODE_PATTERN`, chạy firebase connector |
| `Migration X was modified after being applied` | Sửa file migration cũ | Hoàn tác, viết migration mới |
| DAG không hiện trên UI | Sai `AIRFLOW__CORE__DAGS_FOLDER` / thiếu thư viện trong `.venv-airflow` | `airflow dags list-import-errors` |
