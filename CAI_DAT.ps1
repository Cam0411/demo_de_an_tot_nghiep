# Cài đặt / cập nhật toàn bộ dự án (data-engine + BigQuery + backend + frontend).
# Chạy trong PowerShell, đứng tại thư mục gốc dự án (thư mục có file này):
#     cd E:\data-platform\data-platform
#     powershell -ExecutionPolicy Bypass -File .\CAI_DAT.ps1
# Không sửa .env, không đụng key JSON. Dừng ngay khi có bước lỗi.

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
Write-Host "== Thư mục dự án: $root"

# 1. Kiểm tra code mới đã nằm đúng chỗ
$must = @(
  "data-engine\scripts\sync_bigquery.py",
  "data-engine\storage\bigquery_sync.py",
  "data-engine\scripts\log_types.py",
  "database\migrations\005_log_types.sql",
  "backend\src\modules\analytics\analytics.bigquery.js",
  "backend\src\modules\admin\jobs.js",
  "frontend\src\pages\Admin.jsx"
)
foreach ($f in $must) {
  if (-not (Test-Path (Join-Path $root $f))) {
    throw "Thiếu $f -> giải nén lại zip VÀO THƯ MỤC NÀY ($root), chọn Replace khi được hỏi."
  }
}
if (Test-Path (Join-Path $root "data-platform\data-engine")) {
  Write-Warning "Có thư mục lồng '$root\data-platform' từ lần giải nén trước - có thể xoá."
}
Write-Host "[OK] Đủ file BigQuery / admin / frontend"

# 2. Key và .env (chỉ kiểm tra, không sửa)
foreach ($f in @(".env", "data-engine\config\ga4-service-account.json")) {
  if (-not (Test-Path (Join-Path $root $f))) { throw "Thiếu $f (file riêng của bạn, không có trong zip)" }
}
$key = Get-Content (Join-Path $root "data-engine\config\ga4-service-account.json") -Raw | ConvertFrom-Json
Write-Host "[OK] Key BigQuery: $($key.client_email)  project: $($key.project_id)"

# 3. Python: thư viện, migration, đăng ký log_type, kết nối BigQuery
Set-Location (Join-Path $root "data-engine")
$py = Join-Path $root "data-engine\.venv\Scripts\python.exe"
if (-not (Test-Path $py)) {
  Write-Host "== Tạo .venv"
  python -m venv .venv
}
& $py -m pip install -q -r requirements.txt
if ($LASTEXITCODE) { throw "pip install lỗi" }
& $py -c "import google.cloud.bigquery; print('[OK] google-cloud-bigquery', google.cloud.bigquery.__version__)"
& $py -m scripts.migrate
if ($LASTEXITCODE) { throw "migrate lỗi (MySQL đang chạy? MYSQL_* trong .env đúng?)" }
& $py -m scripts.sync_bigquery --test-connection
if ($LASTEXITCODE) { throw "Chưa kết nối được BigQuery - xem docs\bigquery_dashboard.md mục 1 (bật API, cấp role)" }

# 4. Backend + frontend
Set-Location (Join-Path $root "backend");  npm install --no-audit --no-fund; if ($LASTEXITCODE) { throw "npm install backend lỗi" }
Set-Location (Join-Path $root "frontend"); npm install --no-audit --no-fund; if ($LASTEXITCODE) { throw "npm install frontend lỗi" }
npm run build; if ($LASTEXITCODE) { throw "build frontend lỗi" }
Set-Location $root

Write-Host ""
Write-Host "== XONG. Tiếp theo:"
Write-Host "  1) Đẩy toàn bộ lên BigQuery lần đầu:  cd data-engine; .\.venv\Scripts\python.exe -m scripts.sync_bigquery --full"
Write-Host "  2) Mở dashboard:                      cd backend; npm start   ->  http://localhost:4100"
Write-Host "  3) Kéo dữ liệu trên giao diện:        http://localhost:4100/#/admin"
