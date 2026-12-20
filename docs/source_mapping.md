# Mapping nguồn → warehouse & từ điển dữ liệu

## GA4 (Google Analytics Data API v1beta)

| Report | Dimensions | Metrics | Staging |
|---|---|---|---|
| `traffic` | date, sessionSource, sessionMedium, sessionCampaignName, deviceCategory, country | sessions, totalUsers, newUsers, engagedSessions, engagementRate (tất cả bắt buộc) | `stg_ga4_traffic` |
| `events` | date, eventName, deviceCategory, sessionSource, sessionMedium | eventCount, totalUsers | `stg_ga4_events` |
| `ecommerce` | date, eventName, sessionSource, sessionMedium · lọc eventName ∈ {view_item, add_to_cart, begin_checkout, purchase} | eventCount (bắt buộc); ecommercePurchases, purchaseRevenue (tuỳ chọn) | `stg_ga4_ecommerce` |

- `raw_ga4_*` giữ nguyên chuỗi metric gốc + `metric_types`, `currency_code`, `time_zone`, metric bị bỏ và lý do (`source_metadata`).
- `dimension_key` = md5 các giá trị dimension (trừ date) → khoá duy nhất trong ngày.
- Lưu ý ngữ nghĩa: `totalUsers` **không cộng được** giữa các dòng dimension. Marts chỉ cộng `sessions`, `engagedSessions`, `newUsers`, `eventCount`.
- `purchaseRevenue` theo tiền tệ của property GA4.

## Firebase / Firestore (cấu hình trong `data-engine/config/firebase_entities.yaml`)

| Cột `stg_firebase_orders` | Field Firestore (giả định) | Kiểu |
|---|---|---|
| order_id | document id | text |
| order_code | `orderCode` | text — dùng để ghép với SePay |
| customer_id | `userId` | text |
| status | `status` | text |
| total_amount | `totalAmount` | DECIMAL(18,2) — chấp nhận số hoặc chuỗi "250,000" |
| currency | `currency` | text |
| payment_method | `paymentMethod` | text |
| created_at / updated_at | `createdAt` / `updatedAt` | DATETIME(6), UTC (Timestamp, ISO string, epoch ms/s) |

- Mọi collection (kể cả không có mapping) đều vào `raw_firebase_documents` và `stg_firebase_documents` (JSON, bản mới nhất).
- Kiểu Firestore được chuyển sang JSON: Timestamp → ISO 8601, GeoPoint → `{"__geopoint__": {...}}`, DocumentReference → `{"__ref__": path}`, bytes → base64.
- Field trong `pii_fields` được thay bằng `h:<HMAC-SHA256>` **trước khi lưu** (cả raw).

## SePay

| Cột `stg_sepay_transactions` | Webhook | API v2 |
|---|---|---|
| dedupe_key | sha256(accountNumber·referenceCode·transferType·transferAmount) | sha256(account_number·reference_number·transfer_type·amount) |
| webhook_id / api_id | `id` (int) | `id` (UUID) |
| transaction_at | `transactionDate` (UTC+7) | `transaction_date` (UTC+7) |
| account_number | `accountNumber` | `account_number` |
| sub_account | `subAccount` | `va` |
| bank_brand_name | `gateway` | `bank_brand_name` |
| transfer_type | `transferType` | `transfer_type` (hoặc suy từ amount_in/out) |
| amount | `transferAmount` (VND, số nguyên) | `amount_in` hoặc `amount_out` |
| content | `content` | `transaction_content` |
| reference_number | `referenceCode` | `reference_number` |
| payment_code | `code`, nếu rỗng thì regex trên `content` | như webhook |

## Marts (cho dashboard)

**`mart_daily_business`** — 1 dòng / ngày

| Cột | Định nghĩa |
|---|---|
| orders_count | Số đơn tạo trong ngày (chưa xoá) |
| revenue_orders_count / order_revenue | Đơn không thuộc `ORDER_EXCLUDED_STATUSES` / tổng `total_amount` của chúng |
| payments_in_count / payments_in_amount | Số / tổng tiền chuyển khoản **vào** |
| matched_payments / unmatched_payments | Tiền vào ghép được / không ghép được với đơn |
| sessions, engaged_sessions | GA4 |
| ga4_purchases, ga4_purchase_revenue | GA4 event `purchase` |
| order_conversion_rate | revenue_orders_count / sessions |

**`mart_marketing_channel_daily`** — ngày × source × medium: sessions, engaged_sessions, new_users, add_to_carts, checkouts, purchases, purchase_revenue.

**`mart_payment_daily`** — ngày × tài khoản × chiều tiền × match_status: tx_count, amount.

## API cho dashboard (module Node.js)

Tất cả `GET`, cần đăng nhập (middleware auth sẵn có), trả `{ "data": [...] }`, ngày dạng `YYYY-MM-DD`,
thời điểm dạng ISO UTC (`...Z`), số tiền DECIMAL trả dạng **chuỗi** để không mất độ chính xác.

| Endpoint | Nguồn |
|---|---|
| `/api/analytics/daily?from=&to=` | mart_daily_business |
| `/api/analytics/marketing?from=&to=` | mart_marketing_channel_daily (gộp cả khoảng) |
| `/api/analytics/payments?from=&to=` | mart_payment_daily |
| `/api/analytics/reconciliation?from=&to=` | ops_reconciliation_results (bản mới nhất) |
| `/api/analytics/ops/runs?limit=50` | ops_pipeline_runs |
| `/api/analytics/ops/quality` | kết quả mới nhất của từng luật DQ |
