# Data Platform — GA4 · SePay · Firebase → MySQL → BigQuery → Dashboard

Nền tảng tích hợp dữ liệu cho e-commerce: thu thập, kiểm tra, chuẩn hoá và lưu dữ liệu từ
**Google Analytics 4**, **SePay** và **Firebase / Cloud Firestore** vào **MySQL 8** hiện có
(database `data_flow`), rồi dựng các bảng mart, **chép sang BigQuery** và hiển thị trên **dashboard React** (qua API Node.js).

➡️ BigQuery + dashboard: **[docs/bigquery_dashboard.md](docs/bigquery_dashboard.md)**
➡️ Cách chạy (backend → frontend → kéo dữ liệu trên giao diện): **[docs/huong_dan_chay.md](docs/huong_dan_chay.md)**
➡️ Quy trình 7 bước ↔ code, bảo mật: **[docs/quy_trinh_7_buoc.md](docs/quy_trinh_7_buoc.md)** · Tài liệu trường cho DA: **[docs/data_dictionary.md](docs/data_dictionary.md)**

Chạy hoàn toàn bằng **Python venv**, không cần Docker.

```
GA4 ─┐                    ┌─ raw_* ─→ stg_* ─→ fact_* ─→ mart_* ─→ BigQuery ─→ Node.js API ─→ React dashboard
SePay ┼─→ connectors ─────┤                               │
Firebase┘ (CLI / Airflow) └─ ops_*: runs · checkpoints · data quality · reconciliation
SePay webhook (FastAPI) ──→ raw + staging (realtime)
```

> Bản này được dựng độc lập (chưa có source dự án gốc). Đọc [`docs/assumptions.md`](docs/assumptions.md)
> để xem các giả định cần xác nhận (tên field Firestore, chế độ xác thực webhook SePay...).

## Cấu trúc

| Thư mục | Nội dung |
|---|---|
| `data-engine/connectors/` | 3 connector độc lập (`ga4`, `firebase`, `sepay`) + `base` (interface chung, CLI chung) |
| `data-engine/config/` | `settings.py`, `firebase_entities.yaml`, **`ga4-service-account.json`** (key GA4 của bạn, không commit) |
| `data-engine/storage/` | Kết nối MySQL (SQLAlchemy) + `mysql_connection.py` (hàm `get_mysql_connection()` dùng chung biến `MYSQL_*`) |
| `data-engine/connectors/sepay/webhook.py` | Service nhận webhook SePay (HMAC-SHA256 hoặc API key, chống trùng) |
| `data-engine/transformations/` | SQL dựng `fact_*` và `mart_*` theo cửa sổ ngày |
| `data-engine/quality/` | Luật chất lượng dữ liệu + đối soát chéo nguồn |
| `data-engine/dags/` | 6 DAG Airflow 3 — chỉ gọi connector, không chứa logic extract |
| `data-engine/tests/` | 88 unit test + 9 integration test (MySQL 8 thật; 3 test BigQuery cần emulator) |
| `database/migrations/` | Bảng MySQL: `raw_*`, `stg_*`, `fact_*`, `mart_*`, `ops_*`; 008 tài khoản + quyền + nhật ký; 009 trigger CDC |
| `data-engine/storage/bigquery_sync.py` | Chép stg/fact/mart/ops từ MySQL sang BigQuery (`python -m scripts.sync_bigquery`) |
| `backend/` | Express đọc BigQuery (mặc định, có cache 60 s) hoặc MySQL; đăng nhập + phân quyền phòng ban (`modules/auth`), CDC + thông báo trực tiếp (`modules/monitor`), lịch chạy; `npm start` chạy API + dashboard ở :4100 |
| `frontend/` | Dashboard React + Vite, sáng / tối: Tổng quan, Chỉ số TMĐT (GMV, huỷ, hoàn trả, phễu, SePay), Tồn kho, Giám sát (CDC, nhật ký), Quản trị dữ liệu, Phân quyền; chuông thông báo; test Vitest + Playwright |
| `infrastructure/` | systemd units (Airflow, webhook) và phương án cron không cần Airflow |
| `docs/` | Set up GA4, kiến trúc, mapping dữ liệu, bảo mật, vận hành, giả định |

## Chạy nhanh

Yêu cầu: Python 3.11–3.13, MySQL 8.0.19+, Node 18+ (chỉ cho module backend).

```bash
cp .env.example .env                    # điền MYSQL_HOST / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE ...
cp ~/Downloads/<key>.json data-engine/config/ga4-service-account.json   # key GA4
make venv                               # tạo data-engine/.venv
make migrate                            # tạo 23 bảng trong MYSQL_DATABASE
make check                              # kiểm tra kết nối MySQL + 3 nguồn
```

➡️ Hướng dẫn chi tiết từng bước cho GA4: **[docs/ga4_setup.md](docs/ga4_setup.md)**

Chạy từng connector (độc lập, không cần Airflow):

```bash
cd data-engine && source .venv/bin/activate

python -m scripts.setup_ga4 --property-id 412345678 --write-env     # kiểm tra key + quyền GA4
python -m connectors.ga4.connector --start-date 2026-11-01 --end-date 2026-11-20
python -m connectors.firebase.connector --collection orders --start-date 2026-11-01 --end-date 2026-11-20
python -m connectors.sepay.connector --mode backfill --start-date 2026-11-01 --end-date 2026-11-20
python -m scripts.check_connections

python -m transformations.runner --start-date 2026-11-01 --end-date 2026-11-20   # dựng fact + mart
python -m quality.rules                                                          # kiểm tra chất lượng
python -m quality.reconciliation                                                 # đối soát
python -m scripts.sync_bigquery --full                                           # MySQL -> BigQuery
python -m scripts.run_all                                                        # cả pipeline (+ BigQuery)
```

Tham số chung của mọi connector: `--start-date`, `--end-date`, `--mode incremental|full_refresh|backfill`
(hoặc `--incremental` / `--full-refresh`), `--tenant`, `--batch-size`, `--dry-run`, `--test-connection`.
Không truyền ngày = chạy incremental (GA4: lookback N ngày; Firebase/SePay: từ checkpoint − overlap).

Webhook SePay: `make webhook` (uvicorn :8090, `POST /webhooks/sepay`, `GET /healthz`).
Airflow (venv riêng): `make airflow-venv` rồi `make airflow` (UI http://localhost:8080).

## Test

```bash
make test-unit                                   # không cần DB
mysql -uroot -p -e "CREATE DATABASE data_flow_test CHARACTER SET utf8mb4"
export TEST_WAREHOUSE_DSN='mysql+pymysql://root:<mật-khẩu-URL-encode>@127.0.0.1:3306/data_flow_test'
make test                                        # unit + integration (xoá mọi bảng trong data_flow_test)
make backend-test                                # module Node.js
```

Kết quả lần chạy cuối: 61/61 Python test pass trên MySQL 8.0.46 (user test có mật khẩu chứa `@ : &`),
6/6 Node test pass (kể cả chạy truy vấn thật trên MySQL), 6/6 DAG parse không lỗi trên Airflow 3.3.1,
`airflow dags test warehouse_build` chạy thành công với MySQL.

## Tài liệu

- **[Set up & chạy thử GA4 với file JSON](docs/ga4_setup.md)** ← bắt đầu từ đây
- [Kiến trúc](docs/architecture.md)
- [Mapping nguồn & từ điển dữ liệu](docs/source_mapping.md)
- [Bảo mật](docs/security.md)
- [Triển khai & vận hành & xử lý sự cố](docs/operations.md)
- [Giả định cần xác nhận](docs/assumptions.md)
