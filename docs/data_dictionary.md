# Tài liệu trường dữ liệu (BigQuery dataset `data_flow`)

_Sinh tự động bởi `python -m scripts.data_dictionary` lúc 2026-11-23 08:58 UTC — đừng sửa tay; thêm COMMENT cho cột trong migration rồi chạy lại._

- Mọi thời điểm (TIMESTAMP) là **UTC**; ngày kinh doanh (`business_date`, `order_date`, `payment_date`) theo giờ **Việt Nam**.
- Tiền là **NUMERIC/INT64 VND**, không dùng số thực.
- Mỗi dòng có thêm `_synced_at`: lúc dòng được chép từ MySQL sang BigQuery.
- Cách chép: `upsert` = chỉ gửi dòng mới/sửa theo mốc rồi thay theo khoá chính; `window` = thay lại các ngày gần nhất; `full` = thay cả bảng.

## `stg_ga4_traffic`

- **Một dòng là:** 1 ngày × nguồn/phương tiện/chiến dịch/thiết bị/quốc gia (GA4)
- **Khoá duy nhất:** `source_property_id`, `report_date`, `dimension_key`
- **Partition:** `report_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** window (cửa sổ theo `report_date`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | có |  |
| `source_property_id` | STRING | varchar(32) | khoá |  |
| `report_date` | DATE | date | khoá |  |
| `dimension_key` | STRING | char(32) | khoá | md5 of the dimension values |
| `session_source` | STRING | varchar(255) |  |  |
| `session_medium` | STRING | varchar(255) |  |  |
| `session_campaign_name` | STRING | varchar(500) |  |  |
| `device_category` | STRING | varchar(50) |  |  |
| `country` | STRING | varchar(100) |  |  |
| `sessions` | INT64 | bigint |  |  |
| `total_users` | INT64 | bigint |  |  |
| `new_users` | INT64 | bigint |  |  |
| `engaged_sessions` | INT64 | bigint |  |  |
| `engagement_rate` | NUMERIC | decimal(10,6) |  |  |
| `batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_ga4_events`

- **Một dòng là:** 1 ngày × sự kiện × nguồn/phương tiện (GA4)
- **Khoá duy nhất:** `source_property_id`, `report_date`, `dimension_key`
- **Partition:** `report_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** window (cửa sổ theo `report_date`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | có |  |
| `source_property_id` | STRING | varchar(32) | khoá |  |
| `report_date` | DATE | date | khoá |  |
| `dimension_key` | STRING | char(32) | khoá |  |
| `event_name` | STRING | varchar(100) |  |  |
| `device_category` | STRING | varchar(50) |  |  |
| `session_source` | STRING | varchar(255) |  |  |
| `session_medium` | STRING | varchar(255) |  |  |
| `event_count` | INT64 | bigint |  |  |
| `total_users` | INT64 | bigint |  |  |
| `batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_ga4_ecommerce`

- **Một dòng là:** 1 ngày × sự kiện thương mại điện tử × nguồn/phương tiện (GA4)
- **Khoá duy nhất:** `source_property_id`, `report_date`, `dimension_key`
- **Partition:** `report_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** window (cửa sổ theo `report_date`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | có |  |
| `source_property_id` | STRING | varchar(32) | khoá |  |
| `report_date` | DATE | date | khoá |  |
| `dimension_key` | STRING | char(32) | khoá |  |
| `event_name` | STRING | varchar(100) |  |  |
| `session_source` | STRING | varchar(255) |  |  |
| `session_medium` | STRING | varchar(255) |  |  |
| `event_count` | INT64 | bigint |  |  |
| `ecommerce_purchases` | INT64 | bigint |  | NULL when unavailable/incompatible in the property |
| `purchase_revenue` | NUMERIC | decimal(18,2) |  | GA4 property currency |
| `batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_firebase_orders`

- **Một dòng là:** 1 đơn hàng (Firestore orders)
- **Khoá duy nhất:** `tenant_id`, `order_id`
- **Partition:** `created_at` (theo ngày) · **Cluster:** `tenant_id`, `order_id`
- **Cách chép sang BigQuery:** upsert (mốc `loaded_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `order_id` | STRING | varchar(255) | khoá |  |
| `order_code` | STRING | varchar(100) |  |  |
| `customer_id` | STRING | varchar(255) |  |  |
| `status` | STRING | varchar(50) |  |  |
| `payment_status` | STRING | varchar(30) |  |  |
| `total_amount` | NUMERIC | decimal(18,2) |  |  |
| `subtotal` | NUMERIC | decimal(18,2) |  |  |
| `discount_amount` | NUMERIC | decimal(18,2) |  |  |
| `combo_discount` | NUMERIC | decimal(18,2) |  |  |
| `gift_wrap_fee` | NUMERIC | decimal(18,2) |  |  |
| `coupon_code` | STRING | varchar(100) |  |  |
| `currency` | STRING | varchar(10) |  |  |
| `payment_method` | STRING | varchar(50) |  |  |
| `shipping_carrier` | STRING | varchar(100) |  |  |
| `created_at` | TIMESTAMP | datetime(6) |  |  |
| `updated_at` | TIMESTAMP | datetime(6) |  |  |
| `is_deleted` | BOOL | tinyint(1) | có |  |
| `last_seen_batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_firebase_order_items`

- **Một dòng là:** 1 sản phẩm trong 1 đơn (mảng items của đơn)
- **Khoá duy nhất:** `tenant_id`, `order_id`, `line_no`
- **Partition:** — · **Cluster:** `tenant_id`, `order_id`
- **Cách chép sang BigQuery:** full

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `order_id` | STRING | varchar(255) | khoá |  |
| `line_no` | INT64 | int | khoá |  |
| `product_id` | STRING | varchar(255) |  |  |
| `product_name` | STRING | varchar(500) |  |  |
| `price` | NUMERIC | decimal(18,2) |  |  |
| `quantity` | INT64 | int |  |  |
| `image_url` | STRING | varchar(1000) |  |  |
| `last_seen_batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_firebase_products`

- **Một dòng là:** 1 sản phẩm
- **Khoá duy nhất:** `tenant_id`, `product_id`
- **Partition:** — · **Cluster:** `tenant_id`, `product_id`
- **Cách chép sang BigQuery:** upsert (mốc `loaded_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `product_id` | STRING | varchar(255) | khoá |  |
| `name` | STRING | varchar(500) |  |  |
| `category` | STRING | varchar(255) |  |  |
| `price` | NUMERIC | decimal(18,2) |  |  |
| `stock` | INT64 | int |  |  |
| `material` | STRING | varchar(255) |  |  |
| `slug` | STRING | varchar(500) |  |  |
| `is_popular` | BOOL | tinyint(1) |  |  |
| `is_vip_only` | BOOL | tinyint(1) |  |  |
| `hide_price` | BOOL | tinyint(1) |  |  |
| `created_at` | TIMESTAMP | datetime(6) |  |  |
| `is_deleted` | BOOL | tinyint(1) | có |  |
| `last_seen_batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_firebase_transactions`

- **Một dòng là:** 1 giao dịch thanh toán của đơn (Firestore transactions)
- **Khoá duy nhất:** `tenant_id`, `transaction_id`
- **Partition:** `created_at` (theo ngày) · **Cluster:** `tenant_id`, `order_id`
- **Cách chép sang BigQuery:** upsert (mốc `loaded_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `transaction_id` | STRING | varchar(255) | khoá |  |
| `order_id` | STRING | varchar(100) |  | order code, e.g. DTV-661139 |
| `order_doc_id` | STRING | varchar(255) |  |  |
| `amount` | NUMERIC | decimal(18,2) |  |  |
| `gateway` | STRING | varchar(50) |  |  |
| `kind` | STRING | varchar(50) |  |  |
| `status` | STRING | varchar(30) |  |  |
| `created_at` | TIMESTAMP | datetime(6) |  |  |
| `processed_at` | TIMESTAMP | datetime(6) |  |  |
| `is_deleted` | BOOL | tinyint(1) | có |  |
| `last_seen_batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_firebase_customers`

- **Một dòng là:** —
- **Khoá duy nhất:** `tenant_id`, `document_id`
- **Partition:** — · **Cluster:** `tenant_id`, `customer_id`
- **Cách chép sang BigQuery:** upsert (mốc `loaded_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `document_id` | STRING | varchar(255) | khoá |  |
| `customer_id` | STRING | varchar(100) |  | hashed email (h:...), joins stg_firebase_orders.customer_id |
| `phone_hash` | STRING | varchar(100) |  | hashed phone (h:...) |
| `created_at` | TIMESTAMP | datetime(6) |  |  |
| `is_deleted` | BOOL | tinyint(1) | có |  |
| `last_seen_batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_firebase_documents`

- **Một dòng là:** 1 document Firestore bất kỳ (JSON đầy đủ)
- **Khoá duy nhất:** `tenant_id`, `collection`, `document_id`
- **Partition:** — · **Cluster:** `tenant_id`, `collection`
- **Cách chép sang BigQuery:** upsert (mốc `loaded_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `collection` | STRING | varchar(150) | khoá |  |
| `document_id` | STRING | varchar(255) | khoá |  |
| `data` | JSON | json | có |  |
| `source_created_at` | TIMESTAMP | datetime(6) |  |  |
| `source_updated_at` | TIMESTAMP | datetime(6) |  |  |
| `is_deleted` | BOOL | tinyint(1) | có |  |
| `last_seen_batch_id` | STRING | char(36) | có |  |
| `loaded_at` | TIMESTAMP | datetime(6) | có |  |

## `stg_sepay_transactions`

- **Một dòng là:** 1 giao dịch ngân hàng (gộp webhook + API theo dedupe_key)
- **Khoá duy nhất:** `dedupe_key`
- **Partition:** `transaction_at` (theo ngày) · **Cluster:** `tenant_id`, `payment_code`
- **Cách chép sang BigQuery:** upsert (mốc `updated_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `dedupe_key` | STRING | char(64) | khoá |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `webhook_id` | INT64 | bigint |  |  |
| `api_id` | STRING | varchar(64) |  |  |
| `transaction_at` | TIMESTAMP | datetime(6) | có | UTC |
| `account_number` | STRING | varchar(50) |  |  |
| `sub_account` | STRING | varchar(100) |  |  |
| `bank_brand_name` | STRING | varchar(100) |  |  |
| `transfer_type` | STRING | varchar(3) | có |  |
| `amount` | INT64 | bigint | có | VND, integer |
| `accumulated` | INT64 | bigint |  |  |
| `content` | STRING | text |  |  |
| `reference_number` | STRING | varchar(100) |  |  |
| `payment_code` | STRING | varchar(100) |  | SePay code or extracted with SEPAY_ORDER_CODE_PATTERN |
| `seen_via_webhook` | BOOL | tinyint(1) | có |  |
| `seen_via_api` | BOOL | tinyint(1) | có |  |
| `first_seen_at` | TIMESTAMP | datetime(6) | có |  |
| `updated_at` | TIMESTAMP | datetime(6) | có |  |

## `fact_orders`

- **Một dòng là:** 1 đơn hàng đã chuẩn hoá (is_revenue = tính doanh thu)
- **Khoá duy nhất:** `tenant_id`, `order_id`
- **Partition:** `order_date` (theo ngày) · **Cluster:** `tenant_id`, `order_id`
- **Cách chép sang BigQuery:** full

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `order_id` | STRING | varchar(255) | khoá |  |
| `order_code` | STRING | varchar(100) |  |  |
| `customer_id` | STRING | varchar(255) |  |  |
| `status` | STRING | varchar(50) |  |  |
| `payment_status` | STRING | varchar(30) |  |  |
| `is_revenue` | BOOL | tinyint(1) | có | 0 for excluded statuses (cancelled, refunded...) or deleted |
| `total_amount` | NUMERIC | decimal(18,2) |  |  |
| `currency` | STRING | varchar(10) |  |  |
| `payment_method` | STRING | varchar(50) |  |  |
| `order_date` | DATE | date |  | business-timezone date of created_at |
| `created_at` | TIMESTAMP | datetime(6) |  |  |
| `updated_at` | TIMESTAMP | datetime(6) |  |  |
| `is_deleted` | BOOL | tinyint(1) | có |  |
| `built_at` | TIMESTAMP | datetime(6) | có |  |

## `fact_payments`

- **Một dòng là:** 1 giao dịch ngân hàng đã ghép với đơn (match_status)
- **Khoá duy nhất:** `dedupe_key`
- **Partition:** `payment_date` (theo ngày) · **Cluster:** `tenant_id`, `match_status`
- **Cách chép sang BigQuery:** full

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `dedupe_key` | STRING | char(64) | khoá |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `transaction_at` | TIMESTAMP | datetime(6) | có |  |
| `payment_date` | DATE | date | có |  |
| `account_number` | STRING | varchar(50) |  |  |
| `bank_brand_name` | STRING | varchar(100) |  |  |
| `transfer_type` | STRING | varchar(3) | có |  |
| `amount` | INT64 | bigint | có |  |
| `payment_code` | STRING | varchar(100) |  |  |
| `reference_number` | STRING | varchar(100) |  |  |
| `matched_order_id` | STRING | varchar(255) |  |  |
| `match_status` | STRING | varchar(20) | có |  |
| `seen_via_webhook` | BOOL | tinyint(1) | có |  |
| `seen_via_api` | BOOL | tinyint(1) | có |  |
| `built_at` | TIMESTAMP | datetime(6) | có |  |

## `fact_ga4_traffic_daily`

- **Một dòng là:** 1 ngày × chiều traffic GA4
- **Khoá duy nhất:** `source_property_id`, `report_date`, `dimension_key`
- **Partition:** `report_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** window (cửa sổ theo `report_date`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | có |  |
| `source_property_id` | STRING | varchar(32) | khoá |  |
| `report_date` | DATE | date | khoá |  |
| `dimension_key` | STRING | char(32) | khoá |  |
| `session_source` | STRING | varchar(255) | có |  |
| `session_medium` | STRING | varchar(255) | có |  |
| `session_campaign_name` | STRING | varchar(500) | có |  |
| `device_category` | STRING | varchar(50) | có |  |
| `country` | STRING | varchar(100) | có |  |
| `sessions` | INT64 | bigint | có |  |
| `total_users` | INT64 | bigint | có | not additive across rows |
| `new_users` | INT64 | bigint | có |  |
| `engaged_sessions` | INT64 | bigint | có |  |
| `built_at` | TIMESTAMP | datetime(6) | có |  |

## `mart_daily_business`

- **Một dòng là:** 1 ngày kinh doanh (giờ Việt Nam) × tenant
- **Khoá duy nhất:** `tenant_id`, `business_date`
- **Partition:** `business_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** window (cửa sổ theo `business_date`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `business_date` | DATE | date | khoá |  |
| `orders_count` | INT64 | int | có |  |
| `revenue_orders_count` | INT64 | int | có |  |
| `order_revenue` | NUMERIC | decimal(18,2) | có |  |
| `payments_in_count` | INT64 | int | có |  |
| `payments_in_amount` | INT64 | bigint | có |  |
| `matched_payments` | INT64 | int | có |  |
| `unmatched_payments` | INT64 | int | có |  |
| `sessions` | INT64 | bigint |  |  |
| `engaged_sessions` | INT64 | bigint |  |  |
| `ga4_purchases` | INT64 | bigint |  |  |
| `ga4_purchase_revenue` | NUMERIC | decimal(18,2) |  |  |
| `order_conversion_rate` | NUMERIC | decimal(10,6) |  | revenue orders / sessions |
| `built_at` | TIMESTAMP | datetime(6) | có |  |

## `mart_marketing_channel_daily`

- **Một dòng là:** 1 ngày × nguồn/phương tiện
- **Khoá duy nhất:** `tenant_id`, `business_date`, `session_source`, `session_medium`
- **Partition:** `business_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** window (cửa sổ theo `business_date`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `business_date` | DATE | date | khoá |  |
| `session_source` | STRING | varchar(255) | khoá |  |
| `session_medium` | STRING | varchar(255) | khoá |  |
| `sessions` | INT64 | bigint | có |  |
| `engaged_sessions` | INT64 | bigint | có |  |
| `new_users` | INT64 | bigint | có |  |
| `add_to_carts` | INT64 | bigint | có |  |
| `checkouts` | INT64 | bigint | có |  |
| `purchases` | INT64 | bigint | có |  |
| `purchase_revenue` | NUMERIC | decimal(18,2) | có |  |
| `built_at` | TIMESTAMP | datetime(6) | có |  |

## `mart_payment_daily`

- **Một dòng là:** 1 ngày × tài khoản × chiều tiền × trạng thái ghép đơn
- **Khoá duy nhất:** `tenant_id`, `business_date`, `account_number`, `transfer_type`, `match_status`
- **Partition:** `business_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** window (cửa sổ theo `business_date`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `tenant_id` | STRING | varchar(100) | khoá |  |
| `business_date` | DATE | date | khoá |  |
| `account_number` | STRING | varchar(50) | khoá |  |
| `transfer_type` | STRING | varchar(3) | khoá |  |
| `match_status` | STRING | varchar(20) | khoá |  |
| `tx_count` | INT64 | int | có |  |
| `amount` | INT64 | bigint | có |  |
| `built_at` | TIMESTAMP | datetime(6) | có |  |

## `ops_pipeline_runs`

- **Một dòng là:** 1 lần chạy của 1 log_type
- **Khoá duy nhất:** `run_id`
- **Partition:** — · **Cluster:** `source`
- **Cách chép sang BigQuery:** full

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `run_id` | STRING | char(36) | khoá |  |
| `source` | STRING | varchar(50) | có |  |
| `entity` | STRING | varchar(150) | có |  |
| `mode` | STRING | varchar(20) | có |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `start_date` | DATE | date |  |  |
| `end_date` | DATE | date |  |  |
| `status` | STRING | varchar(10) | có |  |
| `records_extracted` | INT64 | int | có |  |
| `records_loaded` | INT64 | int | có |  |
| `error_message` | STRING | text |  |  |
| `details` | JSON | json |  |  |
| `triggered_by` | STRING | varchar(150) | có |  |
| `started_at` | TIMESTAMP | datetime(6) | có |  |
| `finished_at` | TIMESTAMP | datetime(6) |  |  |

## `ops_data_quality_results`

- **Một dòng là:** 1 lần kiểm tra của 1 quy tắc chất lượng
- **Khoá duy nhất:** `id`
- **Partition:** — · **Cluster:** `source`
- **Cách chép sang BigQuery:** full

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `check_run_id` | STRING | char(36) | có |  |
| `rule_name` | STRING | varchar(100) | có |  |
| `source` | STRING | varchar(50) | có |  |
| `severity` | STRING | varchar(10) | có |  |
| `passed` | BOOL | tinyint(1) | có |  |
| `observed` | NUMERIC | decimal(20,6) |  |  |
| `threshold` | NUMERIC | decimal(20,6) |  |  |
| `details` | JSON | json |  |  |
| `window_start` | DATE | date |  |  |
| `window_end` | DATE | date |  |  |
| `checked_at` | TIMESTAMP | datetime(6) | có |  |

## `ops_reconciliation_results`

- **Một dòng là:** 1 lần đối soát × ngày
- **Khoá duy nhất:** `id`
- **Partition:** — · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** full

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `recon_run_id` | STRING | char(36) | có |  |
| `check_name` | STRING | varchar(100) | có |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `business_date` | DATE | date |  |  |
| `expected` | NUMERIC | decimal(20,2) |  |  |
| `actual` | NUMERIC | decimal(20,2) |  |  |
| `difference` | NUMERIC | decimal(20,2) |  |  |
| `status` | STRING | varchar(10) | có |  |
| `details` | JSON | json |  |  |
| `checked_at` | TIMESTAMP | datetime(6) | có |  |

## `raw_ga4_traffic`

- **Một dòng là:** —
- **Khoá duy nhất:** `id`
- **Partition:** `report_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** upsert (mốc `ingested_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `batch_id` | STRING | char(36) | có |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `source_property_id` | STRING | varchar(32) | có |  |
| `report_date` | DATE | date | có |  |
| `dimensions` | JSON | json | có |  |
| `metrics` | JSON | json | có |  |
| `source_metadata` | JSON | json |  |  |
| `ingested_at` | TIMESTAMP | datetime(6) | có |  |

## `raw_ga4_events`

- **Một dòng là:** —
- **Khoá duy nhất:** `id`
- **Partition:** `report_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** upsert (mốc `ingested_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `batch_id` | STRING | char(36) | có |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `source_property_id` | STRING | varchar(32) | có |  |
| `report_date` | DATE | date | có |  |
| `dimensions` | JSON | json | có |  |
| `metrics` | JSON | json | có |  |
| `source_metadata` | JSON | json |  |  |
| `ingested_at` | TIMESTAMP | datetime(6) | có |  |

## `raw_ga4_ecommerce`

- **Một dòng là:** —
- **Khoá duy nhất:** `id`
- **Partition:** `report_date` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** upsert (mốc `ingested_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `batch_id` | STRING | char(36) | có |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `source_property_id` | STRING | varchar(32) | có |  |
| `report_date` | DATE | date | có |  |
| `dimensions` | JSON | json | có |  |
| `metrics` | JSON | json | có |  |
| `source_metadata` | JSON | json |  |  |
| `ingested_at` | TIMESTAMP | datetime(6) | có |  |

## `raw_firebase_documents`

- **Một dòng là:** —
- **Khoá duy nhất:** `id`
- **Partition:** `ingested_at` (theo ngày) · **Cluster:** `tenant_id`, `collection`
- **Cách chép sang BigQuery:** upsert (mốc `ingested_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `batch_id` | STRING | char(36) | có |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `project_id` | STRING | varchar(100) | có |  |
| `collection` | STRING | varchar(150) | có |  |
| `document_id` | STRING | varchar(255) | có |  |
| `document_path` | STRING | varchar(1000) | có |  |
| `data` | JSON | json | có | PII fields from firebase_entities.yaml are hashed |
| `update_time` | TIMESTAMP | datetime(6) |  |  |
| `ingested_at` | TIMESTAMP | datetime(6) | có |  |

## `raw_sepay_api_transactions`

- **Một dòng là:** —
- **Khoá duy nhất:** `id`
- **Partition:** `ingested_at` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** upsert (mốc `ingested_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `batch_id` | STRING | char(36) | có |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `api_id` | STRING | varchar(64) | có |  |
| `payload` | JSON | json | có |  |
| `ingested_at` | TIMESTAMP | datetime(6) | có |  |

## `raw_sepay_webhook_events`

- **Một dòng là:** —
- **Khoá duy nhất:** `id`
- **Partition:** `received_at` (theo ngày) · **Cluster:** `tenant_id`
- **Cách chép sang BigQuery:** upsert (mốc `received_at`)

| Trường | Kiểu BigQuery | Kiểu MySQL | Bắt buộc | Ý nghĩa |
|---|---|---|---|---|
| `id` | INT64 | bigint | khoá |  |
| `tenant_id` | STRING | varchar(100) | có |  |
| `sepay_id` | INT64 | bigint | có |  |
| `payload` | JSON | json | có |  |
| `received_at` | TIMESTAMP | datetime(6) | có |  |
| `remote_addr` | STRING | varchar(64) |  |  |
