# Hướng dẫn chạy: backend → frontend → kéo dữ liệu từ giao diện

Lệnh dưới đây cho Windows PowerShell, thư mục `E:\data-platform\data-platform`. Không cần thêm gì vào `.env`.

## 0. Một lần duy nhất

Giải nén zip **vào chính thư mục dự án** `E:\data-platform\data-platform` (zip không có thư mục bọc ngoài),
chọn *Replace* khi được hỏi, rồi chạy:
```powershell
cd E:\data-platform\data-platform
powershell -ExecutionPolicy Bypass -File .\CAI_DAT.ps1
```
Script tự kiểm tra đủ file, cài thư viện, chạy migration, thử kết nối BigQuery và build giao diện.
Hoặc làm tay:

```powershell
cd E:\data-platform\data-platform\data-engine
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m scripts.migrate                  # tạo bảng mới (005_log_types) + đăng ký 14 log_type
python -m scripts.log_types --list         # xem các luồng đã đăng ký
python -m scripts.check_connections        # GA4 / Firebase / SePay / BigQuery đều phải [OK]

cd ..\backend;  npm install
cd ..\frontend; npm install; npm run build
```

BigQuery: bật BigQuery API và cấp cho service account `thuan-phat-data@…` hai role BigQuery Data Editor +
BigQuery Job User (xem `docs/bigquery_dashboard.md` mục 1). Lần đầu đẩy toàn bộ:
`python -m scripts.sync_bigquery --full`.

## 1. Thử trước với MySQL (chưa cần BigQuery)

```powershell
cd E:\data-platform\data-platform\backend
$env:ANALYTICS_SOURCE = "mysql"; npm start     # http://localhost:4100 — dashboard đọc MySQL local
```
Mở http://localhost:4100: trang **Tổng quan** phải có số liệu. Mở **Quản trị dữ liệu**: bảng
"Luồng dữ liệu (log_type)" có 14 dòng. Đóng cửa sổ này (Ctrl+C) trước khi sang bước 2.

## 2. Chạy thật với BigQuery

Mở **cửa sổ PowerShell mới** (để biến `ANALYTICS_SOURCE` ở bước 1 không còn):

```powershell
cd E:\data-platform\data-platform\backend
npm start                                      # http://localhost:4100 — API đọc BigQuery + dashboard
```
Dòng log đầu phải là `analytics on http://127.0.0.1:4100 (data: BigQuery alert-nimbus-484012-j6.data_flow)`.
Giữ cửa sổ này mở trong suốt thời gian dùng.

**Khi sửa giao diện** (không bắt buộc): mở thêm một cửa sổ:
```powershell
cd E:\data-platform\data-platform\frontend
npm run dev                                    # http://localhost:5173, tự cập nhật khi sửa code
```

## 3. Kéo dữ liệu ngay trên giao diện

Mở http://localhost:4100/#/admin (trang **Quản trị dữ liệu**).

**Chạy một luồng (log_type)** — bảng "Luồng dữ liệu (log_type)":
- Mỗi dòng là một nhánh: `ga4_traffic`, `firebase_orders`, `sepay_transactions`…, có trạng thái lần chạy
  gần nhất. Bấm **Chạy** để kéo riêng nhánh đó (chế độ daily). Nhánh lỗi chỉ cần chạy lại riêng nó.
- `sepay_webhook` là dữ liệu SePay tự đẩy về theo thời gian thực nên không có nút Chạy.

**Chạy theo nhóm / backfill** — khung "Chạy đồng bộ dữ liệu":

| Muốn | Chọn | Ngày |
|---|---|---|
| Kéo GA4 / Firebase / SePay mới nhất | Kéo dữ liệu GA4 / Firebase / SePay | để trống (daily) |
| Kéo lại một khoảng bị thiếu | Kéo dữ liệu GA4 hoặc SePay | chọn Từ–Đến (backfill) |
| Tính lại số liệu sau khi kéo | Dựng lại fact & mart (MySQL) | trống hoặc cùng khoảng |
| Đưa lên BigQuery cho dashboard | Đẩy MySQL lên BigQuery | trống |
| Sửa BigQuery khi bị lệch | Đẩy MySQL lên BigQuery + **Chép toàn bộ** | trống |
| Làm tất cả theo thứ tự | Chạy toàn bộ pipeline (bấm xác nhận 2 lần) | trống hoặc khoảng ngày |

Bấm **Chạy ngay** → khung **Tiến trình** hiện nhật ký trực tiếp; xong sẽ ghi *Thành công* hoặc *Lỗi* kèm
lý do. Mỗi lúc chỉ chạy một tác vụ. Sau khi xong, các thẻ trạng thái, bảng log_type và bảng so sánh
MySQL ↔ BigQuery tự cập nhật; trang **Tổng quan** có số mới khi bấm "↻ Tải lại".

Thứ tự đúng khi làm tay: **Kéo dữ liệu → Dựng lại fact & mart → Đẩy lên BigQuery** (hoặc một lần "Chạy toàn bộ pipeline").

## Vì sao kéo Firebase xong mà dashboard cũ không có số?

Đơn từ Firebase đi qua 3 tầng: `stg_firebase_orders` → `fact_orders` → `mart_daily_business`.
Hai tầng sau chỉ được tính khi chạy *Dựng lại fact & mart* — mặc định **3 ngày gần nhất** — và ở chế độ
BigQuery còn cần *Đẩy lên BigQuery*. Bản này sửa cả hai phía:

- Khối **Đơn hàng** (COD, chưa thanh toán, trạng thái, khách đặt nhiều, khuyến mãi), KPI doanh thu/đơn và
  biểu đồ số đơn theo ngày đọc **thẳng `stg_firebase_orders`** → có số ngay sau khi kéo Firebase.
- Tác vụ **Kéo dữ liệu Firebase** (và nút Chạy của mọi log_type `firebase_*`) tự chạy tiếp
  *Dựng lại fact & mart* cho 365 ngày, nên top sản phẩm, đối soát SePay… cũng cập nhật.
- Tiền vào SePay, phiên GA4, kênh marketing vẫn lấy từ mart (cần kéo GA4/SePay rồi dựng mart).

Nếu khối Đơn hàng vẫn trống: kiểm tra `SELECT COUNT(*), SUM(created_at IS NULL) FROM stg_firebase_orders;`
— đơn thiếu `createdAt` trên Firebase không có ngày nên không lọc theo khoảng ngày được; và `TENANT_ID` của
backend phải trùng với lúc kéo dữ liệu (cả hai đọc cùng `.env`).

## Firebase: kéo theo khoảng ngày, collection còn thiếu

**Kéo theo start_date / end_date.** Mọi collection của shop là `sync: full` (không có `updatedAt`).
- Không chọn ngày → đọc toàn bộ collection, document biến mất được đánh dấu `is_deleted`, rồi dựng lại fact & mart 365 ngày.
- Có ngày → chỉ đọc document có `created_field` (createdAt / created_at) nằm trong khoảng, **không** đánh dấu xoá
  (vì chỉ đọc một phần), checkpoint giữ nguyên, rồi dựng lại fact & mart đúng khoảng đó.
  Kiểu của field ngày (Timestamp / chuỗi ISO / số epoch) được tự nhận từ một document mẫu.
- Lưu ý: đơn tạo trước khoảng ngày nhưng vừa đổi trạng thái sẽ **không** được cập nhật khi kéo theo ngày;
  chạy một lần không chọn ngày (ví dụ mỗi đêm) để bắt các thay đổi đó.

```
python -m connectors.firebase.connector --all --start-date 2026-11-01 --end-date 2026-11-23
python -m connectors.firebase.connector --collection orders --start-date 2026-11-20 --end-date 2026-11-23
```

**Collection đã có / còn thiếu.**

| Collection | Trong kho | Ghi chú |
|---|---|---|
| orders (+ items) | `stg_firebase_orders`, `stg_firebase_order_items` | typed |
| products | `stg_firebase_products` | typed |
| transactions | `stg_firebase_transactions` | typed |
| customers | `stg_firebase_customers` (mới, migration 006) | email/phone/tên đã hash; `customer_id` = cùng khoá với `stg_firebase_orders.customer_id` |
| promotions, coupons, promotion_products, catalogs, users | chỉ JSON trong `stg_firebase_documents` | chưa rõ cấu trúc field thật |

Xem field thật trước khi tạo bảng typed cho promotions/coupons (đọc từ kho, PII đã hash):

```
python -m scripts.firebase_gaps            # tổng hợp
python -m scripts.firebase_gaps --fields   # từng field + tỉ lệ có giá trị
python -m scripts.firebase_gaps --live     # so với collection thật trên Firestore
```

Trang **Quản trị dữ liệu** cũng có bảng "Collection Firebase trong kho". Sau khi cập nhật code: chạy
`python -m scripts.migrate` (tạo `stg_firebase_customers`), rồi kéo Firebase một lần không chọn ngày.

## 4. Tự động: lịch chạy trên trang Quản trị

Quản trị dữ liệu → **Lịch chạy tự động** → **+ Thêm lịch**:
- *Hằng ngày lúc* HH:MM (giờ Việt Nam), có thể chọn ngày trong tuần (T2…CN), ví dụ toàn bộ pipeline 07:00.
- *Lặp lại mỗi* 5 phút … 24 giờ, tính từ 0h (15 phút = :00 :15 :30 :45), ví dụ Firebase mỗi 15 phút.
- *Khoảng dữ liệu*: để trống = mặc định của tác vụ. Với Firebase nên **để trống** (đọc toàn bộ): có khoảng ngày thì
  đơn cũ vừa thanh toán / vừa huỷ không được cập nhật.
- *Đẩy lên BigQuery sau khi xong*: bật khi dashboard đọc BigQuery (mặc định).

Lịch lưu trong bảng `ops_job_schedules` (cần `python -m scripts.migrate`) và **chạy trong tiến trình backend**:
`npm start` phải đang chạy. Mỗi lần một tác vụ; lịch đến giờ mà đang có tác vụ khác thì chờ, quá lâu thì ghi "Bỏ qua".
Lần chạy bị lỡ khi server tắt không chạy bù. Chạy nhiều backend thì đặt `SCHEDULER_ENABLED=false` ở các bản còn lại.
Muốn chạy kể cả khi backend tắt: dùng Task Scheduler / cron như cũ (`note_chay_script`, mục 8).

## Vì sao đổi trạng thái trên Firebase mà dashboard vẫn hiện trạng thái cũ?

Dữ liệu đi qua 3 chặng: Firestore → (kéo Firebase) → MySQL → (đẩy BigQuery) → BigQuery → dashboard.
1. **Chưa đẩy lên BigQuery.** Dashboard đọc BigQuery (mặc định). Trước đây kéo Firebase chỉ cập nhật MySQL; giờ tác vụ
   kéo dữ liệu tự đẩy lên BigQuery khi xong (ô *Đẩy lên BigQuery sau khi xong*).
2. **Trình duyệt dùng lại kết quả cũ.** API trả `Cache-Control: max-age=60` nên trong 1 phút trình duyệt không hỏi lại
   server. Đã đổi thành `no-store`. Trang Tổng quan tự tải lại khi một tác vụ chạy xong (kể cả ở tab khác), khi quay lại
   tab sau hơn 1 phút và 5 phút một lần; dòng "số liệu tải lúc …" cho biết lần tải gần nhất.
3. **So sánh bảng chỉ đếm số dòng.** Đơn đổi từ chưa thanh toán sang đã thanh toán không đổi số dòng, nên bảng so sánh
   vẫn báo "Khớp". Giờ có thêm trạng thái **"BigQuery cũ hơn MySQL"** (so thời điểm thay đổi mới nhất).
4. **Kéo Firebase theo khoảng ngày** chỉ đọc đơn *tạo* trong khoảng đó: đơn cũ vừa thanh toán không được kéo lại.

## Trang "Chỉ số TMĐT" và giao diện sáng / tối

Menu **Chỉ số TMĐT** (`#/commerce`) đọc một API `/api/analytics/commerce?from=…&to=…` (MySQL hoặc BigQuery, như trang Tổng quan) và gọi thêm kỳ trước cùng độ dài để so sánh.

| Chỉ số | Cách tính |
|---|---|
| GMV | tổng `total_amount` mọi đơn trong kỳ (đơn bị xoá trên Firebase không tính) |
| Doanh thu thuần | GMV trừ đơn huỷ và đơn hoàn trả; mỗi đơn thuộc đúng một nhóm nên thuần + huỷ + hoàn trả = GMV |
| Tỷ lệ huỷ | đơn huỷ ÷ mọi đơn |
| Tỷ lệ hoàn trả | đơn hoàn trả ÷ đơn đã tới tay khách (đã giao + hoàn trả) |
| AOV | doanh thu thuần ÷ số đơn thuần |
| Đã thanh toán | đơn thuần có `payment_status` = paid ÷ đơn thuần |
| UPT, giá bán TB | từ `stg_firebase_order_items` của đơn thuần |
| SePay khớp đơn | giao dịch tiền vào `matched` ÷ giao dịch tiền vào (`fact_payments`) |

Trạng thái nào là hoàn trả / huỷ / đã giao đặt bằng `ORDER_RETURNED_STATUSES`, `ORDER_CANCELLED_STATUSES`, `ORDER_DELIVERED_STATUSES` (xem `.env.example`; không đặt thì dùng mặc định). Bảng nào chưa có (ví dụ `stg_firebase_transactions` chưa đẩy lên BigQuery) thì riêng biểu đồ đó báo trống, phần còn lại vẫn hiện.

Góc phải thanh menu có nút **Tự động / Sáng / Tối**. Tự động theo cài đặt máy; Sáng hoặc Tối được nhớ trong trình duyệt.

## Vì sao dashboard tải lâu? (đọc từ BigQuery)

Mỗi biểu đồ là một job BigQuery (tối thiểu 1–3 giây dù bảng nhỏ); trang Tổng quan gọi khoảng 15 job,
Chỉ số TMĐT khoảng 25. BigQuery giữ kết quả 24 giờ, nên mở lại sau vài ngày (hoặc đổi khoảng ngày) sẽ
chậm hơn lần đầu. Bảng chưa đồng bộ lên BigQuery làm truy vấn đó chờ tới khi báo lỗi.

- Backend giữ kết quả BigQuery 60 giây (`ANALYTICS_CACHE_SECONDS`): mở lại trang, phòng ban khác mở cùng
  trang, hay trang tự tải lại khi có thay đổi đều không chạy lại truy vấn.
- Thẻ phụ (cohort, chất lượng, đồng bộ…) lỗi hay quá lâu thì hiện trống, không còn chặn cả trang.
- Nhanh nhất khi demo: cho dashboard đọc MySQL, không cần sửa `.env`:

```powershell
cd backend
$env:ANALYTICS_SOURCE="mysql"; npm start
```

Dữ liệu vẫn được đẩy lên BigQuery như cũ; chỉ dashboard đọc MySQL (vài mili giây mỗi biểu đồ).

## Tài khoản và phân quyền theo phòng ban

Chạy migration một lần sau khi cập nhật code (tạo bảng tài khoản, quyền, nhật ký và các trigger CDC):

```powershell
cd data-engine
.venv\Scripts\python -m scripts.migrate
```

Nếu báo lỗi **1419** (*You do not have the SUPER privilege and binary logging is enabled*): MySQL đang bật binlog
và tài khoản dataflow không được tạo trigger. Đăng nhập MySQL bằng root, chạy một lần
`SET GLOBAL log_bin_trust_function_creators = 1;` rồi chạy lại migrate. Muốn giữ sau khi khởi động lại
MySQL: thêm `log_bin_trust_function_creators=1` vào mục `[mysqld]` của `my.ini`.

**Lần đầu mở dashboard** chưa có tài khoản nào: trang hiện dải vàng *Chưa có tài khoản nào* — lúc này ai mở được
trang (máy này, hoặc có API key) đều là quản trị. Bấm **Tạo tài khoản quản trị**; từ đó mọi người phải đăng nhập.

Trang **Phân quyền** (chỉ quản trị):

- Tạo tài khoản cho từng người, chọn phòng ban: Kinh doanh, Kho, Marketing, Kế toán hoặc Quản trị.
- Ma trận quyền: tick phòng ban nào được xem nhóm dữ liệu nào. Mặc định:

| Phòng ban | Thấy |
|---|---|
| Kinh doanh | Bán hàng: đơn, doanh thu, GMV, huỷ / hoàn trả, khách, cohort, khuyến mãi |
| Kho | Tồn kho: trang Tồn kho, sản phẩm bán chạy, danh mục, giỏ hàng |
| Marketing | GA4: phiên, kênh, phễu (và mã khuyến mãi) |
| Kế toán | Tài chính: SePay, giao dịch, đối soát |
| Quản trị | Toàn bộ, kể cả Quản trị dữ liệu, Phân quyền và nhật ký |

- Khoá tài khoản, đổi phòng ban hoặc đặt lại mật khẩu: người đó bị đăng xuất ngay.
- Quyền được kiểm tra **ở backend** trên từng request; trang chỉ ẩn phần sẽ bị từ chối. Trang trộn nhiều nhóm
  (Tổng quan, Chỉ số TMĐT) chỉ trả về phần thuộc nhóm được tick.
- Nhật ký ghi: đăng nhập (đúng / sai), bị chặn truy cập, tạo / sửa tài khoản, đổi quyền và mọi thao tác ghi ở
  trang Quản trị dữ liệu.

Mở dashboard qua tên miền / ngrok: API key (`ANALYTICS_API_KEY`) giờ chỉ là cổng mạng; sau khi đã có tài khoản,
có API key vẫn phải đăng nhập. Chạy sau HTTPS thì cookie phiên tự bật `Secure`.

## Không đăng nhập được / Quên mật khẩu

Trước hết chạy migrate một lần để có bảng mã đặt lại (`010_password_resets.sql`):

```powershell
cd data-engine; .\.venv\Scripts\activate; python -m scripts.migrate
```

**Thông báo khi đăng nhập nay nói đúng lý do:**

| Thông báo | Nghĩa là | Làm gì |
|---|---|---|
| Sai tên đăng nhập hoặc mật khẩu | sai thật | gõ **tên đăng nhập** (vd `admin`), không phải tên hiển thị; bấm "Hiện" để xem mình gõ gì; để ý Caps Lock |
| Tài khoản này đang bị khoá | mật khẩu đúng nhưng tài khoản bị khoá | admin bấm "Mở khoá" ở trang Phân quyền |
| Nhập sai quá nhiều lần… | sai 8 lần liền | chờ 10 phút hoặc dùng Quên mật khẩu |
| Không kết nối được MySQL / Thiếu bảng | lỗi máy chủ, không phải mật khẩu | bật MySQL, kiểm tra `MYSQL_*`, chạy migrate |

**Quên mật khẩu (nhân viên):** trang đăng nhập → *Quên mật khẩu?* → nhập tên đăng nhập → *Gửi yêu cầu*.
Admin vào **Phân quyền → Yêu cầu quên mật khẩu → Tạo mã & đưa cho họ**, gửi mã 8 ký tự (vd `K7QM-3XPA`) qua Zalo.
Nhân viên nhập mã + mật khẩu mới → vào thẳng dashboard. Mã dùng 1 lần, hết hạn sau 30 phút, sai 5 lần là huỷ.
Admin cũng có thể bấm **Mã đặt lại** ở từng dòng tài khoản mà không cần chờ yêu cầu.

**Admin quên mật khẩu (hoặc không ai đăng nhập được):** hai cách, đều làm trên máy chạy server.

1. Bấm *Quên mật khẩu?* với tên `admin`: mã đặt lại **in ngay trong cửa sổ backend** (dòng `[auth] mã đặt lại: ...`).
2. Hoặc đặt thẳng mật khẩu mới bằng lệnh (không cần dashboard):

```powershell
cd backend
npm run reset-password -- --list          # xem tên đăng nhập + tài khoản nào đang khoá
npm run reset-password -- admin           # nhập mật khẩu mới 2 lần (không hiện chữ)
npm run reset-password -- admin --unlock  # đồng thời mở khoá
npm run reset-password -- admin --check   # chỉ thử xem một mật khẩu có đúng không
```

Mọi lần đặt lại đều ghi vào Nhật ký, và đăng xuất các phiên cũ của tài khoản đó.

## CDC, thông báo trực tiếp và trang Giám sát

Trigger trên các bảng (đơn, sản phẩm, giao dịch SePay, đối soát, giao dịch Firebase, lần chạy pipeline, kiểm tra
chất lượng) ghi mỗi thay đổi vào `ops_change_events` — dù thay đổi đến từ nút trên dashboard, lịch chạy hay chạy
script bằng tay. Backend đọc bảng này mỗi `CDC_POLL_MS` (3 giây) và đẩy xuống các trang đang mở:

- Chuông 🔔 trên menu: danh sách thay đổi, số chưa đọc. Thông báo nổi góc phải cho việc quan trọng: đơn mới,
  đơn huỷ / đã thanh toán, tiền vào, thanh toán chưa khớp, hết hàng, pipeline lỗi.
- Trang đang mở tự tải lại số liệu (tối đa một lần mỗi 8 giây).
- Mỗi người chỉ nhận thay đổi thuộc nhóm dữ liệu phòng ban mình được xem.
- Chấm tròn cạnh chuông: xanh = đang nhận, vàng = đang kết nối lại, đỏ = mất kết nối.

Trang **Giám sát**: số trigger (phải đủ 11/11), lần quét cuối, thay đổi theo giờ trong 24 giờ, nhật ký thay đổi
(lọc theo nhóm), lần chạy pipeline và chất lượng dữ liệu (nhóm Vận hành), nhật ký truy cập (quản trị).
Thay đổi cũ hơn `CDC_RETENTION_DAYS` (14 ngày) tự xoá.

Nếu dùng nginx phía trước: tắt buffer cho `/api/monitor/stream` (backend đã gửi `X-Accel-Buffering: no`).

## 5. Kiểm tra hằng ngày

- Quản trị dữ liệu: dải trạng thái phía trên là *Tất cả nguồn dữ liệu bình thường*.
- Bảng log_type: không có dòng *Lỗi*; rê chuột lên dòng để xem lý do.
- Bảng So sánh MySQL ↔ BigQuery: các bảng dữ liệu *Khớp* (ops_* lệch nhẹ là bình thường).
- Chất lượng dữ liệu (trang Tổng quan): quy tắc `bigquery_copy_matches` *Đạt*.

## BigQuery Sandbox (chưa bật billing)

Project chưa gắn tài khoản thanh toán là "Sandbox": BigQuery cấm lệnh ghi DML (DELETE/INSERT/MERGE).
`sync_bigquery` tự nhận ra (log: *BigQuery sandbox … using WRITE_TRUNCATE load jobs*) và chuyển sang
**load job thay cả bảng** — miễn phí, vẫn an toàn (thay bảng là nguyên tử), chỉ không còn nạp tăng dần.
Muốn ép luôn chế độ này: biến môi trường `BQ_WRITE_MODE=load` (không cần sửa .env).

Giới hạn Sandbox nên biết: bảng tự hết hạn sau **60 ngày** kể từ khi tạo (lần đồng bộ sau tạo lại),
10 GB lưu trữ, 1 TB truy vấn/tháng. Ở chế độ này bảng được tạo **không partition** để dữ liệu cũ hơn
60 ngày không bị BigQuery tự xoá. Khi bật billing (Console → Billing → Link a billing account; dung lượng
dự án này vẫn nằm trong mức miễn phí hằng tháng), lần chạy sau tự dùng lại DML; chạy một lần `--full`
để tạo lại bảng có partition.

## Sự cố thường gặp

| Hiện tượng | Xử lý |
|---|---|
| Bảng log_type báo "Chưa có bảng ops_log_types" | `python -m scripts.migrate` |
| Job lỗi `Python of data-engine not found` | Chưa có `data-engine\.venv` (bước 0) |
| BigQuery `403 Access Denied` | Thiếu 2 role ở bước 0 |
| Kiểm tra BigQuery báo "BigQuery has N rows, MySQL M" | Có dòng bị xoá trong MySQL → chạy "Đẩy lên BigQuery" + Chép toàn bộ |
| `401 set ANALYTICS_API_KEY…` khi mở qua tên miền/proxy | Đặt `ANALYTICS_API_KEY` khi chạy server, client gửi header `x-api-key` |
| Migrate báo lỗi 1419 khi tạo trigger | `SET GLOBAL log_bin_trust_function_creators = 1;` bằng root (xem mục Tài khoản và phân quyền) |
| Trang Giám sát: Trigger CDC dưới 11/11 | Chạy lại `python -m scripts.migrate` |
| Quên mật khẩu quản trị duy nhất | Quản trị khác đặt lại ở trang Phân quyền; nếu không còn ai: xoá dòng đó trong `app_users` (hết tài khoản → trang về chế độ tạo quản trị đầu tiên) |
| Backend trả 503 "Không đọc được tài khoản từ MySQL" | MySQL đang dừng hoặc sai mật khẩu; backend cố ý khoá lại thay vì mở cho mọi người. Bật MySQL rồi tải lại |
| Một phòng ban thấy "Không có quyền" | Quản trị tick thêm nhóm dữ liệu ở trang Phân quyền |
| `429 too many requests` | Đợi 1 phút; tăng `ANALYTICS_RATE_LIMIT` nếu dashboard dùng chung nhiều người |
