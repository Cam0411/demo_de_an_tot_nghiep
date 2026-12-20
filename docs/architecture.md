# Kiến trúc

## Luồng dữ liệu

```
                 ┌──────────────── Python data engine (venv) ────────────────┐
GA4 Data API ───→│ GA4Connector      ─┐                                       │
Firestore    ───→│ FirebaseConnector ─┼→ raw_* (payload gốc) → stg_* (typed,    │
SePay API v2 ───→│ SepayConnector    ─┘   dedupe)    ↑                        │
SePay webhook───→│ FastAPI receiver ──────────────────┘ (realtime)            │
                 │ transformations/sql → fact_* → mart_*  (MySQL data_flow)    │
                 │ quality/ → ops_data_quality_results, ops_reconciliation_*   │
                 └───────────────────────────────────────────────────────────┘
       Airflow 3 (hoặc cron) chỉ gọi các hàm trên  ·  Node.js module đọc marts/ops (read-only)
```

## Các lớp dữ liệu (MySQL 8, một database `data_flow`)

MySQL không có schema riêng như PostgreSQL, nên mỗi lớp là một **tiền tố tên bảng**.
Mọi cột DATETIME lưu **UTC** (session đặt `time_zone='+00:00'`); ngày kinh doanh tính bằng
`DATE(CONVERT_TZ(cột, '+00:00', '+07:00'))` — không cần nạp bảng múi giờ vào MySQL.

| Tiền tố | Vai trò | Cách ghi |
|---|---|---|
| `raw_` | Payload nguồn nguyên bản (GA4 metric để dạng chuỗi gốc, document Firestore đã hash PII, webhook SePay) | Append; webhook unique theo `sepay_id` |
| `stg_` | Một dòng / thực thể, có kiểu dữ liệu | GA4: thay thế theo (property, ngày). Firebase/SePay: upsert theo khoá tự nhiên |
| `fact_` | Fact chuẩn hoá: `fact_orders`, `fact_payments` (đã ghép đơn), `fact_ga4_traffic_daily` | Dựng lại theo cửa sổ ngày, trong 1 transaction |
| `mart_` | Bảng cho dashboard: `mart_daily_business`, `mart_marketing_channel_daily`, `mart_payment_daily` | Xoá + chèn theo cửa sổ |
| `ops_` | `ops_pipeline_runs`, `ops_checkpoints`, `ops_data_quality_results`, `ops_reconciliation_results`, `ops_schema_migrations` | — |

## Thiết kế connector

Mọi connector kế thừa `BaseConnector` với vòng đời chung:

```
validate_config() → prepare(ctx) → [extract → transform → load] theo từng batch → finalize()
```

- **Chạy độc lập**: cùng một class dùng cho CLI, Airflow, test, backfill. DAG không chứa logic extract.
- **Batch atomic**: raw + staging + checkpoint của một batch commit trong cùng transaction.
- **Idempotent**: chạy lại bất kỳ cửa sổ nào không sinh dòng trùng.
- **Checkpoint**: chỉ cửa sổ suy ra từ checkpoint (incremental) mới được đẩy checkpoint; backfill theo ngày không làm lùi/nhảy checkpoint.
- **Theo dõi**: mỗi lần chạy ghi `ops_pipeline_runs` (running → success/failed, số bản ghi, lỗi).

Khác biệt theo nguồn (không ép chung một cơ chế):

| | GA4 | Firebase | SePay |
|---|---|---|---|
| Đơn vị batch | 1 report × 1 ngày | 1 trang document | 1 trang API (100 giao dịch) |
| Incremental | Lookback `GA4_LOOKBACK_DAYS` ngày tới hôm qua (GA4 còn điều chỉnh số) | `updatedAt ≥ checkpoint − 30 phút` | Webhook realtime + poll API `checkpoint − 24h` để vá lỗ hổng |
| Ghi staging | Thay cả ngày | Upsert theo document id | Upsert theo `dedupe_key`, gộp webhook + API |
| Xoá ở nguồn | Không áp dụng | `--full-refresh` đánh dấu `is_deleted` | Không áp dụng |
| Kiểm tra trước khi chạy | Metadata + checkCompatibility; metric bắt buộc thiếu → dừng, metric tuỳ chọn thiếu → bỏ và ghi lý do | Field mẫu trong `--test-connection` | Token, chế độ xác thực webhook |

### Vì sao SePay dùng `dedupe_key`

`id` của webhook là số nguyên, `id` của API v2 là UUID — không ghép được trực tiếp. Theo khuyến nghị
của SePay, khoá chống trùng là `account_number | referenceCode | transferType | amount` (băm SHA-256).
Nhờ vậy cùng một giao dịch đến từ webhook và từ API chỉ là một dòng, kèm cờ `seen_via_webhook` /
`seen_via_api` — dùng để phát hiện webhook bị lỡ.

## Ghép thanh toán ↔ đơn hàng

`fact_payments.match_status`:

| Trạng thái | Ý nghĩa |
|---|---|
| `matched` | Có mã đơn, tìm thấy đơn, đúng số tiền |
| `amount_mismatch` | Đúng đơn nhưng lệch tiền |
| `order_not_found` | Có mã nhưng chưa có đơn (đơn có thể về sau — các giao dịch này được ghép lại trong 30 ngày) |
| `no_code` | Nội dung chuyển khoản không có mã đơn |
| `outgoing` | Tiền ra |

## Lịch chạy (Airflow)

| DAG | Lịch (giờ VN) | Việc |
|---|---|---|
| `ga4_daily` | 06:15 hằng ngày | kiểm tra quyền → 3 report × N ngày lookback |
| `firebase_daily` | phút 05 mỗi giờ | 1 task / collection trong YAML |
| `sepay_sync` | 30 phút/lần | vá giao dịch webhook bị lỡ |
| `warehouse_build` | phút 45 mỗi giờ | dựng 3 ngày gần nhất |
| `data_quality` | sau mỗi lần `warehouse_build` (Asset) | fail nếu có luật mức `error` |
| `reconciliation` | 07:30 hằng ngày | đối soát 7 ngày trước |

Mọi DAG (trừ `data_quality`) nhận tham số `start_date` / `end_date` khi trigger tay để backfill.
Retry: 3 lần, backoff mũ, tối đa 30 phút; `max_active_runs=1`; `catchup=False`.
