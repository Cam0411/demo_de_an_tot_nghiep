# Bảo mật

## Bí mật & cấu hình
- Không có credential nào trong code. Mọi giá trị đọc từ biến môi trường / file env (`.env` ở gốc dự án khi chạy local, `/etc/data-platform/data-platform.env` trên server, quyền `600`).
- `.gitignore` chặn `.env*` và `data-engine/config/*.json` (key GA4/Firebase). Chỉ file mẫu `ga4-service-account.json.example` được commit. Lệnh `setup_ga4 --copy` đặt quyền 600 cho key.
- File env được **ứng dụng tự đọc** (pydantic-settings), không `source` bằng bash. Kết nối MySQL được dựng bằng `URL.create(...)` nên mật khẩu chứa ký tự đặc biệt không cần mã hoá và không bị hiểu sai.
- Các trường bí mật dùng `SecretStr` → không lộ khi in settings/log. `setup_ga4` không bao giờ in private key.

## Quyền tối thiểu
| Thành phần | Quyền |
|---|---|
| GA4 service account | **Viewer** trên property, scope `analytics.readonly` |
| Firebase service account | **Cloud Datastore Viewer** (chỉ đọc) |
| SePay API token | Chỉ quyền đọc giao dịch |
| Data engine → MySQL | `SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP` trên `data_flow.*` (DROP chỉ cần khi chạy test) |
| Node API → MySQL | User riêng chỉ `SELECT` trên các bảng mart/ops (dưới) |

```sql
CREATE USER 'dashboard_api'@'%' IDENTIFIED BY '...';
GRANT SELECT ON data_flow.mart_daily_business          TO 'dashboard_api'@'%';
GRANT SELECT ON data_flow.mart_marketing_channel_daily TO 'dashboard_api'@'%';
GRANT SELECT ON data_flow.mart_payment_daily           TO 'dashboard_api'@'%';
GRANT SELECT ON data_flow.ops_pipeline_runs            TO 'dashboard_api'@'%';
GRANT SELECT ON data_flow.ops_data_quality_results     TO 'dashboard_api'@'%';
GRANT SELECT ON data_flow.ops_reconciliation_results   TO 'dashboard_api'@'%';
```
Nếu MySQL không nằm trên cùng máy, giới hạn host (`'user'@'10.0.0.%'`) thay cho `'%'` và bật TLS.

## Webhook SePay
- **HMAC-SHA256** (khuyến nghị): `X-Sepay-Signature = sha256=hex(HMAC(secret, "{timestamp}.{raw_body}"))`, `X-Sepay-Timestamp` lệch tối đa 300 giây (chống replay). So sánh constant-time.
- Hoặc **API key**: `Authorization: Apikey <key>`.
- Giới hạn body 64 KB, validate payload chặt (Pydantic): `transferType ∈ {in,out}`, số tiền nguyên ≥ 0.
- Chống trùng: `sepay_id` UNIQUE; lần gửi lại trả `{"success": true}` để SePay ngừng retry.
- Lỗi lưu DB → HTTP 500 để SePay gửi lại; xác thực sai → 401; payload sai → 400.
- Log chỉ ghi `id`, số tiền, chiều tiền — không ghi nội dung chuyển khoản (có thể chứa tên người).
- Không mở docs/OpenAPI. Service chỉ nghe `127.0.0.1`; đặt sau nginx/Caddy có HTTPS.

```nginx
location /webhooks/sepay {
    proxy_pass http://127.0.0.1:8090;
    proxy_set_header X-Forwarded-For $remote_addr;
    client_max_body_size 64k;
}
```

## Dữ liệu cá nhân
- Field khai báo trong `pii_fields` (email, số điện thoại, địa chỉ...) được thay bằng HMAC-SHA256 có khoá (`PII_HASH_SALT`) **trước khi ghi**, kể cả bảng raw. Vẫn join/đếm được (cùng email → cùng hash), không đọc ngược được.
- Thiếu `PII_HASH_SALT` khi có `pii_fields` → connector dừng, không lưu dữ liệu chưa che.

## API Node.js
- Bắt buộc truyền middleware xác thực có sẵn của backend (`authenticate`); có hook `authorize` để kiểm tra vai trò.
- Tenant lấy từ `req.user`, không lấy từ query string.
- Mọi câu SQL dùng placeholder `?`; validate ngày, giới hạn khoảng 366 ngày, `limit` ≤ 500.
- Lỗi nội bộ trả `internal error`, không lộ thông điệp DB.

## Checklist trước khi lên production
- [ ] `ENVIRONMENT=production`, `LOG_FORMAT=json`
- [ ] Sinh `PII_HASH_SALT` (`python -c "import secrets; print(secrets.token_hex(32))"`) và lưu ở nơi an toàn
- [ ] Key GA4 nằm ở `data-engine/config/` với quyền 600 (hoặc ngoài thư mục dự án), không có trong git
- [ ] Webhook SePay ở chế độ HMAC, URL HTTPS
- [ ] User MySQL riêng cho engine và cho API (read-only)
- [ ] Airflow metadata là database MySQL riêng (không dùng SQLite của `standalone`), đổi mật khẩu admin
- [ ] Sao lưu MySQL định kỳ (`mysqldump --single-transaction data_flow`)
