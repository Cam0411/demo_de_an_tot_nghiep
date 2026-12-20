# Quy trình 7 bước ↔ code của dự án

Tài liệu này đối chiếu quy trình xây dựng luồng dữ liệu (7 bước, 4 nguyên tắc) với code hiện tại:
cái gì đã có sẵn, cái gì mới bổ sung, và nằm ở file nào. Code base giữ nguyên; phần bổ sung chỉ để
mỗi bước có chỗ cụ thể trong hệ thống.

```
Nguồn (API) → [B1–B2] hiểu + truy cập → [B3–B4] tham số hoá, khai báo log_type
           → [B5] raw + bảng con → [B6] nạp tăng dần → [B7] BigQuery + tài liệu → Dashboard / DA
```

## 4 nguyên tắc

| Nguyên tắc | Trong dự án | Nơi trong code |
|---|---|---|
| **Giữ dữ liệu gốc** | Mọi nguồn ghi JSON nguyên bản vào `raw_*` (kèm `ingested_at`, `batch_id`) trước khi biến đổi | `raw_ga4_*`, `raw_firebase_documents`, `raw_sepay_api_transactions`, `raw_sepay_webhook_events` (migration 002) |
| **Cô lập lỗi** | Mỗi log_type là một lần chạy riêng trong `ops_pipeline_runs`; một nhánh lỗi không chặn nhánh khác. **Mới:** GA4 tách thành 3 lần chạy (traffic / events / ecommerce) thay vì một lần chung | `connectors/*/connector.py`, `scripts/run_all.py`, `dags/ga4_daily_dag.py` |
| **Chạy lại an toàn** | Staging upsert theo khoá chính; transformations thay theo cửa sổ ngày; BigQuery thay trong 1 transaction theo khoá/ngày → chạy lại không sinh trùng | `storage/repository.py` (`upsert`, `replace_partition`), `storage/bigquery_sync.py` |
| **Tách theo tenant** | Mọi bảng có `tenant_id` (khoá chính + cluster BigQuery). **Mới:** `shop_id`, `shop_name` trong registry `ops_log_types` (mặc định `shop_id = TENANT_ID`, một shop mỗi tenant) | `config/settings.py` (`SHOP_ID`, `SHOP_NAME` tuỳ chọn) |

## 7 bước

| Bước | Đã có | Bổ sung lần này |
|---|---|---|
| **B1. Đọc docs, xác định path** | `connectors/ga4/reports.py` (3 report), `config/firebase_entities.yaml` (9 collection, ưu tiên orders/transactions/products), SePay `/transactions` | Cột `grain` + `incremental` trong `ops_log_types` ghi lại "một dòng là gì" và "lần sau bắt đầu từ đâu" cho từng path |
| **B2. Cấu hình truy cập** | Key/token trong `.env` và `data-engine/config/*.json`, không ghi cứng; `--test-connection`, `python -m scripts.check_connections` | Backend có thể dùng key **chỉ đọc** riêng: `ANALYTICS_BQ_CREDENTIALS` (BigQuery Data Viewer + Job User) |
| **B3. Tham số hoá** | `--tenant`, `--start-date/--end-date`, `--mode incremental/backfill/full_refresh`; retry + exponential backoff khi 429/5xx (tenacity) | Trang Quản trị ghi rõ mỗi job là **daily** (không chọn ngày) hay **backfill** (có ngày) |
| **B4. Khai báo log_type** | `ops_pipeline_runs` (source + entity) | **Mới:** bảng `ops_log_types` (migration 005) = "database admin": 14 log_type sinh tự động từ code (`python -m scripts.log_types --register`, tự chạy trong `scripts.migrate`). Cột `enabled/schedule/owner/notes` do người vận hành sửa. Trang Quản trị có bảng log_type với trạng thái riêng và nút **Chạy** từng nhánh |
| **B5. JSON → bảng** | raw + bảng con: `stg_firebase_orders` + `stg_firebase_order_items` (tách mảng items), `stg_sepay_transactions`, `stg_ga4_*`; snake_case | — |
| **B6. Nạp tăng dần** | Connectors: checkpoint trong `ops_checkpoints`, upsert theo khoá | **Mới (BigQuery):** chế độ `upsert` — chỉ gửi dòng có `loaded_at/updated_at/ingested_at >= mốc − 10 phút`, rồi thay theo khoá chính (tương đương `MERGE ON key`), mốc lưu trong `ops_checkpoints` và chỉ tiến khi kiểm tra đạt. Dùng `>=` để không bỏ sót dòng đúng mốc; khoá chính làm dòng gửi lại vô hại |
| **B7. BigQuery + tài liệu** | Kiểu rõ ràng (NUMERIC cho tiền, TIMESTAMP UTC), partition theo ngày cho GA4/mart, cluster `tenant_id` | **Mới:** partition theo thời gian tạo cho `stg_firebase_orders` (`created_at`), `stg_sepay_transactions` (`transaction_at`), `fact_orders` (`order_date`), `fact_payments` (`payment_date`); cluster theo cột lọc/nối (`order_id`, `payment_code`…). **Kiểm tra sau khi đẩy** mỗi bảng: số dòng khớp MySQL + không trùng khoá chính → ghi vào `ops_data_quality_results` (quy tắc `bigquery_copy_matches`). **Tài liệu trường** cho DA: `docs/data_dictionary.md` (sinh bằng `python -m scripts.data_dictionary`) |

## Cách mỗi bảng được đẩy lên BigQuery

| Chế độ | Bảng | Cách làm |
|---|---|---|
| `upsert` (B6) | `stg_firebase_orders`, `_products`, `_transactions`, `_documents` (mốc `loaded_at`) · `stg_sepay_transactions` (mốc `updated_at`) · `raw_*` nếu bật (mốc `ingested_at`) | Gửi phần thay đổi, thay theo khoá chính trong 1 transaction |
| `window` | `stg_ga4_*`, `fact_ga4_traffic_daily`, `mart_*` | Thay lại các ngày gần nhất (mặc định 3 ngày) |
| `full` | `stg_firebase_order_items` (dòng bị xoá cứng khi đơn đổi), `fact_orders`, `fact_payments`, `ops_*` | Thay cả bảng |

Lần đầu (hoặc `--full`) mọi bảng chép toàn bộ. Nếu MySQL có dòng bị xoá cứng ở bảng `upsert`,
kiểm tra sau khi đẩy sẽ báo lệch số dòng → chạy `python -m scripts.sync_bigquery --full`
(hoặc nút "Chép toàn bộ" trên trang Quản trị). Nên chạy `--full` định kỳ một lần mỗi đêm.

## Bảo mật backend

- Mặc định chỉ chấp nhận truy cập từ chính máy chạy server; nếu request đi qua reverse proxy
  (có `X-Forwarded-For`) mà chưa đặt `ANALYTICS_API_KEY` thì bị từ chối.
- So khoá bằng `timingSafeEqual`; header bảo mật (CSP, X-Frame-Options, nosniff, Referrer-Policy).
- Giới hạn tần suất: 240 request/phút/IP cho `/api`, 10 lần/phút cho việc chạy job.
- BigQuery: mọi truy vấn có tham số (không ghép chuỗi), giới hạn 2 GB dữ liệu quét và 30 giây mỗi truy vấn
  (`ANALYTICS_BQ_MAX_BYTES`, `ANALYTICS_BQ_TIMEOUT_MS`).
- Chạy job: chỉ danh sách cố định; log_type lấy từ registry nhưng tên được kiểm tra bằng regex và lệnh
  dựng từ mẫu cố định, không dùng shell; bắt buộc header `X-Requested-With` (chống trang lạ gửi lệnh);
  mỗi lần chạy ghi log `[admin] job … started … (by <ip>)`.
- Lỗi nội bộ không trả chi tiết ra ngoài; tắt hẳn trang quản trị bằng `ANALYTICS_ADMIN_DISABLED=1`.
