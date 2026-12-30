# Bài 01: Microservices OTA & Docker Multi-stage

## 1. Mục tiêu học & kiến trúc tóm tắt

Sau bài này, bạn sẽ hiểu và tự kiểm chứng được:

- Cách tổ chức monorepo npm workspaces trong `services/` với gói dùng chung `@ota/shared`.
- Vai trò, cổng mạng, và cơ chế chịu lỗi (resilience) của từng microservice:
  - **`mock-suppliers` (`:4000`):** Giả lập kho khách sạn/chuyến bay (`DAD`, `SGN`, `HAN`, `BKK`, `SIN`), yêu cầu header `X-Supplier-Key`, cung cấp `/admin/faults` để tiêm lỗi latency / HTTP 503 / hold failure.
  - **`search-service` (`:3001`):** Gọi song song hotel + flight supplier, lưu snapshot ưu đãi vào Firestore collection `offers`, tích hợp **timeout 3s, retry 1 lần, Circuit Breaker** (`failureThreshold = 5`, `cooldownMs = 15000`), và **Graceful Degradation** (một bên chết vẫn trả kết quả bên còn lại kèm `degradedSuppliers`).
  - **`booking-service` (`:3002`):** Bảo vệ chống tạo trùng bằng header `Idempotency-Key` (Firestore transaction), mã hóa số hộ chiếu bằng **Cloud KMS**, chạy **mini-Saga** (`hold hotel` -> `hold flight`, nếu bước sau lỗi tự gọi `cancel hotel` để rollback về `FAILED_COMPENSATED`), enqueue Cloud Tasks + fallback timer nội bộ (`ENABLE_LOCAL_EXPIRY_TIMER=true`) + `/internal/reconcile`.
  - **`fulfillment-service` (`:3003`):** Lắng nghe Pub/Sub `booking.confirmed`, ký voucher bằng Cloud KMS (`RSA_SIGN_PKCS1_2048_SHA256`), upload JSON + TXT lên GCS (`vouchers/<bookingId>.json` và `.txt`), tạo V4 signed URL qua IAM `signBlob`, và ghi audit log `ota-booking-audit`.
- Cách viết Dockerfile **multi-stage** tối ưu bảo mật: build trên `node:24-slim`, runtime chỉ cài `--omit=dev`, chạy bằng user không phải root (`USER node`), tích hợp `HEALTHCHECK` gọi `/healthz`.

```mermaid
flowchart LR
  Client["PowerShell Client"] -->|"GET /api/v1/search"| Search["search-service (:3001)"]
  Client -->|"POST /api/v1/bookings"| Booking["booking-service (:3002)"]
  Search -->|"GET /hotels/search, /flights/search"| Mock["mock-suppliers (:4000)"]
  Booking -->|"POST /hotels|flights/hold|confirm|cancel"| Mock
  Booking -->|"publish booking.confirmed"| PubSub["Pub/Sub (floci-gcp)"]
  PubSub --> Fulfill["fulfillment-service (:3003)"]
```

### Quy ước endpoint chuẩn (từ `services/shared/src/server.ts`)

Cả 4 services đều dùng `createServiceApp()` nên có sẵn:
- `GET /healthz` -> Liveness probe (`200 { status: "ok" }`)
- `GET /readyz` -> Readiness probe (`200 { status: "ready" }` hoặc `503`)
- `GET /metrics` -> Prometheus metrics (`http_requests_total`, `http_request_duration_seconds`, cùng custom metrics của từng service)

### Biến mật khẩu dev của `mock-suppliers`

- Hotel key mặc định (dev): `dev-hotel-supplier-key` (`HOTEL_SUPPLIER_KEY`)
- Flight key mặc định (dev): `dev-flight-supplier-key` (`FLIGHT_SUPPLIER_KEY`)
- Khi `NODE_ENV=production`, `mock-suppliers` **từ chối khởi động** nếu thiếu hai biến này (trong K8s được nạp từ Secret `mock-suppliers-keys`).

---

## 2. Lệnh Windows PowerShell 5.1 thực hành (copy-paste ngay)

### Bước 1: Kiểm tra kiểu dữ liệu, unit test và build TypeScript

Mở PowerShell tại `C:\Users\Sinh_\Projects\traveloka-ota-gcp`:

```powershell
# Kiểm tra Node 24
node -v

# Cài dependencies nếu chưa cài
npm --prefix services ci

# Chạy typecheck, unit test và build toàn bộ 5 workspaces
npm --prefix services run typecheck
npm --prefix services run test:unit
npm --prefix services run build
```

**Kết quả kỳ vọng:**
- `node -v` hiển thị `v24.x.x`.
- `typecheck`, `test:unit`, `build` đều kết thúc với mã lỗi `0` (sinh ra thư mục `dist/` trong từng service).

### Bước 2: Build thử Docker image multi-stage (chạy non-root)

> Lưu ý quan trọng: **context build bắt buộc là `services`**, không phải thư mục con của từng service, vì Dockerfile cần đọc `services/package-lock.json` và `services/shared/`.

```powershell
docker build -f services\mock-suppliers\Dockerfile -t ota-mock-suppliers:local services
docker build -f services\search-service\Dockerfile -t ota-search-service:local services
docker build -f services\booking-service\Dockerfile -t ota-booking-service:local services
docker build -f services\fulfillment-service\Dockerfile -t ota-fulfillment-service:local services

# Xác nhận container chạy bằng user 'node' (không phải root)
docker run --rm --entrypoint id ota-search-service:local
```

**Kết quả kỳ vọng:**
- `id` trả về `uid=1000(node) gid=1000(node) groups=1000(node)`.

### Bước 3: Chạy full stack Docker Compose, bootstrap & tích hợp với `floci-gcp`

`docker/compose.yaml` khởi động đồng thời cả 6 containers trên network `ota-net`: `floci-gcp` (`:4588`), `floci-ui` (`http://localhost:4500`), `mock-suppliers` (`:4000`), `search-service` (`:3001`), `booking-service` (`:3002`), `fulfillment-service` (`:3003`).

```powershell
# Khởi động cả stack
docker compose -f docker\compose.yaml up -d
. .\scripts\env.ps1
Invoke-RestMethod http://localhost:4588/_floci/health

# Bootstrap resources lần đầu (nếu chưa chạy Terraform apply)
.\scripts\bootstrap-floci.ps1

# Quan trọng: ở lần boot sạch đầu tiên, nếu fulfillment-service khởi động trước khi
# subscription booking-events-fulfillment tồn tại, hãy restart nó để kết nối lại Pub/Sub:
docker compose -f docker\compose.yaml restart fulfillment-service

# Chạy smoke test E2E toàn luồng (Search -> Booking -> Pay -> Fulfillment -> Voucher/Audit)
.\scripts\e2e-smoke.ps1

# Hoặc chạy bộ test tích hợp cấp SDK trong services/shared
npm --prefix services run test:integration
```

**Kết quả kỳ vọng:** `e2e-smoke.ps1` và toàn bộ test trong `services\shared\test\gcp.integration.test.ts` pass xanh (tự tạo tài nguyên có suffix ngẫu nhiên `ota-it-*` và tự dọn dẹp).

### Bước 4: Gọi thử `mock-suppliers` cục bộ (nếu đã chạy container hoặc `node`)

Nếu đang chạy stack (cục bộ qua `node` hoặc port-forward từ GKE ở Bài 04):

```powershell
# Kiểm tra kho khách sạn Đà Nẵng (DAD)
Invoke-RestMethod `
  -Uri "http://localhost:4000/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03" `
  -Headers @{ "X-Supplier-Key" = "dev-hotel-supplier-key" } | ConvertTo-Json -Depth 4

# Thử sai key -> kỳ vọng HTTP 401
try {
  Invoke-RestMethod -Uri "http://localhost:4000/hotels/search?destination=DAD" -Headers @{ "X-Supplier-Key" = "wrong-key" }
} catch {
  Write-Host "HTTP Status: $([int]$_.Exception.Response.StatusCode)" -ForegroundColor Yellow
}
```

---

## 3. Bài tập phá/sửa thực chiến: Bật Fault Injection để quan sát Graceful Degradation, Circuit Breaker & Mini-Saga

**Tình huống:** Nhà cung cấp khách sạn (`hotel`) bất ngờ trả `503 Service Unavailable` hoặc bị trễ mạng nặng. Mục tiêu của bạn là chứng minh:
1. `search-service` không sập toàn trang mà vẫn trả vé máy bay (`degradedSuppliers: ["hotel"]`).
2. Sau 5 lỗi liên tiếp (`failureThreshold = 5`), Circuit Breaker chuyển từ `0 (CLOSED)` sang `2 (OPEN)`.
3. `booking-service` tự rollback (hủy giữ phòng khách sạn) khi bước giữ vé máy bay thất bại (`FAILED_COMPENSATED`).

*(Chạy khi có `mock-suppliers:4000`, `search-service:3001`, `booking-service:3002` đang truy cập được qua local hoặc `kubectl port-forward`.)*

### Bước 1 — Phá: Bật lỗi 100% cho `hotel` supplier

```powershell
$faultHotel = @{
  hotel = @{
    errorRate = 1.0
    latencyMs = 200
  }
} | ConvertTo-Json -Depth 4

Invoke-RestMethod -Method POST -Uri "http://localhost:4000/admin/faults" -ContentType "application/json" -Body $faultHotel
```

### Bước 2 — Quan sát Graceful Degradation & Circuit Breaker mở

```powershell
# Gọi liên tục 6 lần để kích hoạt Circuit Breaker (failureThreshold=5)
1..6 | ForEach-Object {
  $res = Invoke-RestMethod "http://localhost:3001/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo"
  Write-Host "Lần $_ -> offers=$($res.offers.Count), degraded=$($res.degradedSuppliers -join ',')"
}

# Đọc metric Prometheus từ search-service
(Invoke-WebRequest -UseBasicParsing "http://localhost:3001/metrics").Content -split "`n" |
  Select-String "ota_circuit_breaker_state|ota_supplier_requests_total"
```

**Kết quả kỳ vọng:**
- `degraded=hotel`, nhưng `offers` vẫn trả về các chuyến bay Đà Nẵng (`VN120`, `VJ632`) — không trả HTTP 500!
- Metric `ota_circuit_breaker_state{service="search-service",supplier="hotel"}` chuyển thành **`2` (`OPEN`)**.
- Các lần gọi tiếp theo tăng `ota_supplier_requests_total{...,supplier="hotel",outcome="circuit_open"}` ngay lập tức (fail-fast).

### Bước 3 — Quan sát Mini-Saga Rollback (`FAILED_COMPENSATED`)

Gỡ lỗi hotel, bật `flight.forceHoldFail = true` qua `/admin/faults`, sau đó tạo một combo offer mới và gọi `POST /api/v1/bookings`:

```powershell
Invoke-RestMethod -Method DELETE -Uri "http://localhost:4000/admin/faults"

$faultFlightHold = @{
  flight = @{
    forceHoldFail = $true
  }
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method POST -Uri "http://localhost:4000/admin/faults" -ContentType "application/json" -Body $faultFlightHold

$search = Invoke-RestMethod "http://localhost:3001/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo"
$offerId = $search.offers[0].offerId

$bookingBody = @{
  offerId = $offerId
  guest = @{
    fullName       = "Nguyen Van A"
    email          = "vana@example.com"
    passportNumber = "C1234567"
  }
} | ConvertTo-Json -Depth 4

try {
  Invoke-RestMethod -Method POST -Uri "http://localhost:3002/api/v1/bookings" `
    -Headers @{ "Idempotency-Key" = "chaos-saga-$(Get-Random)" } `
    -ContentType "application/json" -Body $bookingBody
} catch {
  $reader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
  Write-Host "Saga response: $([int]$_.Exception.Response.StatusCode) $($reader.ReadToEnd())" -ForegroundColor Yellow
}

# Kiểm tra metric compensation
(Invoke-WebRequest -UseBasicParsing "http://localhost:3002/metrics").Content -split "`n" |
  Select-String "ota_saga_compensations_total|ota_bookings_total"
```

**Kết quả kỳ vọng:**
- `booking-service` giữ hotel trước, sau đó gặp lỗi `503` khi giữ flight do `forceHoldFail = true`, tự gọi `POST /hotels/cancel` để trả phòng, trả **HTTP `502`** với `"status": "FAILED_COMPENSATED"`.
- Metric `ota_saga_compensations_total{...,outcome="compensated"}` tăng lên `1`.

### Bước 4 — Sửa & xác minh hồi phục

```powershell
# Đảm bảo không còn fault nào đang bật
Invoke-RestMethod -Method DELETE -Uri "http://localhost:4000/admin/faults"
Invoke-RestMethod -Method GET -Uri "http://localhost:4000/admin/faults"

# Đợi > 15s (cooldownMs) để Circuit Breaker chuyển HALF_OPEN -> gọi thử để về CLOSED (0)
Start-Sleep -Seconds 16
$ok = Invoke-RestMethod "http://localhost:3001/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo"
Write-Host "Offers=$($ok.offers.Count), degraded='$($ok.degradedSuppliers -join ',')'"
(Invoke-WebRequest -UseBasicParsing "http://localhost:3001/metrics").Content -split "`n" |
  Select-String "ota_circuit_breaker_state"
```

**Kết quả kỳ vọng:** `degraded=''`, `ota_circuit_breaker_state{...,supplier="hotel"} 0`.
