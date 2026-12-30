# Bài 05: Observability trên GKE (OTel, Jaeger, Prometheus & Grafana)

## 1. Mục tiêu học & kiến trúc tóm tắt

Sau bài này, bạn sẽ vận hành và đọc được cả **3 trụ cột Observability** (Logs, Metrics, Traces) đã triển khai sẵn trong [k8s/observability/](../../k8s/observability/kustomization.yaml):

```mermaid
flowchart LR
  subgraph OTA["Namespace: ota"]
    Search["search-service (:3001)"]
    Booking["booking-service (:3002)"]
    Fulfill["fulfillment-service (:3003)"]
    Mock["mock-suppliers (:4000)"]
  end

  subgraph OBS["Namespace: observability"]
    Otel["OTel Collector\n(gRPC :4317 / HTTP :4318)"]
    Jaeger["Jaeger\n(UI :16686)"]
    Prom["Prometheus\n(:9090, scrape 15s)"]
    Grafana["Grafana\n(:3000, ota-overview)"]
  end

  Search -->|"OTLP HTTP /v1/traces"| Otel
  Booking -->|"OTLP HTTP /v1/traces"| Otel
  Fulfill -->|"OTLP HTTP /v1/traces (traceparent từ Pub/Sub)"| Otel
  Otel -->|"OTLP gRPC :4317"| Jaeger

  Prom -.->|"GET /metrics"| Search
  Prom -.->|"GET /metrics"| Booking
  Prom -.->|"GET /metrics"| Fulfill
  Prom -.->|"GET /metrics"| Mock

  Grafana --> Prom
  Grafana --> Jaeger
```

### Danh sách dịch vụ & cổng trong `observability`

| Thành phần | Image | Cổng Service | Ghi chú cấu hình |
|---|---|---|---|
| **OTel Collector** | `otel/opentelemetry-collector-contrib:0.114.0` | `:4317` (gRPC), `:4318` (HTTP), `:13133` (health) | Nhận OTLP từ `ota`, batch 2s, đẩy sang `jaeger.observability.svc.cluster.local:4317`. |
| **Jaeger** | `jaegertracing/all-in-one:latest` | `:16686` (UI), `:4317`, `:4318`, `:13133` | `COLLECTOR_OTLP_ENABLED=true`, giữ tối đa `5000` traces trong RAM. |
| **Prometheus** | `prom/prometheus:v2.55.1` | `:9090` | Tự động discover pods trong namespace `ota` có annotation `prometheus.io/scrape: "true"`. |
| **Grafana** | `grafana/grafana:11.4.0` | `:3000` | Tài khoản lab: `admin` / `admin` (bật Anonymous Viewer), nạp sẵn 2 datasources (Prometheus + Jaeger) và dashboard **`Traveloka OTA Overview`** (UID `ota-overview`, **9 panels**). |

### 9 panels trên Dashboard `Traveloka OTA Overview`

1. **Search API p95 Latency (s)** — `http_request_duration_seconds_bucket{service="search-service",route="/api/v1/search"}`
2. **Supplier Error Rate (%)** — `ota_supplier_requests_total{outcome!="success"}`
3. **Circuit Breaker State** — `ota_circuit_breaker_state` (`0=CLOSED` xanh, `1=HALF_OPEN` vàng, `2=OPEN` đỏ)
4. **Fulfillment DLQ (`nacked_dlq`)** — `ota_fulfillment_messages_total{outcome="nacked_dlq"}`
5. **Saga Compensations** — `ota_saga_compensations_total`
6. **Bookings by Status** — `ota_bookings_total`
7. **Supplier Latency p95 (s)** — `ota_supplier_request_duration_seconds_bucket`
8. **Fulfillment Messages by Outcome** — `ota_fulfillment_messages_total`
9. **HTTP Request Rate by Service & Status** — `http_requests_total`

> **Điểm sáng kiến trúc:** `booking-service` chèn W3C `traceparent` vào payload & attributes của `BookingEvent` trên Pub/Sub (`services/booking-service/src/app.ts`), còn `fulfillment-service` trích xuất `traceparent` để tạo span con `fulfillment.process_message` (`services/fulfillment-service/src/processor.ts`). Nhờ đó bạn xem được **1 distributed trace liền mạch** đi xuyên qua hàng đợi bất đồng bộ Pub/Sub!

---

## 2. Lệnh Windows PowerShell 5.1 thực hành (copy-paste ngay)

### Bước 1: Kiểm tra stack Observability đã Ready

```powershell
$kc = ".kube\floci-gke.yaml"
kubectl --kubeconfig $kc get pods,svc -n observability
```

**Kết quả kỳ vọng:** Cả 4 pods `otel-collector`, `jaeger`, `prometheus`, `grafana` đều `1/1 Running`.

### Bước 2: Mở port-forward đồng thời cho Jaeger, Prometheus & Grafana

Trong PowerShell 5.1, bạn có thể chạy trực tiếp từng lệnh ở 3 cửa sổ riêng:

```powershell
# Cửa sổ 1 — Prometheus (:9090)
kubectl --kubeconfig .kube\floci-gke.yaml -n observability port-forward svc/prometheus 9090:9090

# Cửa sổ 2 — Jaeger UI (:16686)
kubectl --kubeconfig .kube\floci-gke.yaml -n observability port-forward svc/jaeger 16686:16686

# Cửa sổ 3 — Grafana (:3000, pre-provisioned dashboard Traveloka OTA Overview - 9 panels)
kubectl --kubeconfig .kube\floci-gke.yaml -n observability port-forward svc/grafana 3000:3000
```

Hoặc mở nền cả 5 port-forward (3 observability + 2 API) bằng một lệnh:

```powershell
$kc = (Resolve-Path ".kube\floci-gke.yaml").Path

# Port-forward Observability UIs
Start-Process kubectl -ArgumentList "--kubeconfig `"$kc`" -n observability port-forward svc/prometheus 9090:9090" -WindowStyle Minimized
Start-Process kubectl -ArgumentList "--kubeconfig `"$kc`" -n observability port-forward svc/jaeger 16686:16686" -WindowStyle Minimized
Start-Process kubectl -ArgumentList "--kubeconfig `"$kc`" -n observability port-forward svc/grafana 3000:3000" -WindowStyle Minimized

# Port-forward các API để bắn traffic thực tế
Start-Process kubectl -ArgumentList "--kubeconfig `"$kc`" -n ota port-forward svc/search-service 3001:3001" -WindowStyle Minimized
Start-Process kubectl -ArgumentList "--kubeconfig `"$kc`" -n ota port-forward svc/booking-service 3002:3002" -WindowStyle Minimized
```

Mở trình duyệt:
- **Grafana:** `http://localhost:3000` (đăng nhập `admin` / `admin` -> thư mục **OTA** -> **Traveloka OTA Overview**)
- **Jaeger UI:** `http://localhost:16686`
- **Prometheus:** `http://localhost:9090/targets` *(kiểm tra job `ota-pods` phải hiện cả 4 targets ở trạng thái **UP**)*
- **Floci UI:** `http://localhost:4500` *(theo dõi các object voucher & audit log sinh ra trong GCS)*

### Bước 3: Bắn 1 luồng E2E hoàn chỉnh (Search -> Booking -> Pay -> Fulfillment)

```powershell
# 1. Search combo Đà Nẵng
$search = Invoke-RestMethod "http://localhost:3001/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo"
$offerId = $search.offers[0].offerId
Write-Host "Chọn offerId: $offerId"

# 2. Tạo booking (kèm Idempotency-Key)
$bookingBody = @{
  offerId = $offerId
  guest = @{
    fullName       = "Tran Thi B"
    email          = "tranb@example.com"
    passportNumber = "B9876543"
  }
} | ConvertTo-Json -Depth 4

$bk = Invoke-RestMethod -Method POST -Uri "http://localhost:3002/api/v1/bookings" `
  -Headers @{ "Idempotency-Key" = "obs-demo-$(Get-Random)" } `
  -ContentType "application/json" -Body $bookingBody
$bookingId = $bk.bookingId
Write-Host "Created booking: $bookingId ($($bk.status))"

# 3. Thanh toán -> phát event booking.confirmed kèm W3C traceparent lên Pub/Sub
$paid = Invoke-RestMethod -Method POST -Uri "http://localhost:3002/api/v1/bookings/$bookingId/pay"
Write-Host "Paid status: $($paid.status)"

# 4. Đợi vài giây để fulfillment-service tiêu thụ, ký KMS, upload GCS & cập nhật Firestore
Start-Sleep -Seconds 5
Invoke-RestMethod -Uri "http://localhost:3002/api/v1/bookings/$bookingId" | ConvertTo-Json -Depth 5
```

**Kết quả kỳ vọng:**
- `status` chuyển thành `"FULFILLED"`.
- Trường `voucher` chứa `objectPath` (`vouchers/<bookingId>.json`), `textObjectPath`, `signature`, `signedUrl`, `issuedAt`.
- Mở **Jaeger (`http://localhost:16686`)**, chọn Service `booking-service` -> **Find Traces** -> mở trace `POST /api/v1/bookings/:id/pay` sẽ thấy cả span con **`fulfillment.process_message`** thuộc `fulfillment-service`!
- Kiểm tra JSON audit log có xuất hiện trên Cloud Logging (`floci-gcp`):

```powershell
$logBody = @{
  resourceNames = @("projects/floci-local")
  filter        = 'logName="projects/floci-local/logs/ota-booking-audit"'
} | ConvertTo-Json -Depth 4

Invoke-RestMethod -Method POST -Uri "http://localhost:4588/v2/entries:list" `
  -Headers @{ Authorization = "Bearer floci" } -ContentType "application/json" -Body $logBody |
  ConvertTo-Json -Depth 6
```

---

## 3. Bài tập phá/sửa thực chiến: Kích hoạt lỗi DLQ (`nacked_dlq`), bắt cảnh báo trên Grafana & truy vết trên Jaeger

**Tình huống:** Một booking được đánh dấu `simulateFailure: true` rồi thanh toán (`/pay`) để phát event `booking.confirmed` vào topic `booking-events`. Bạn cần chứng minh:
1. `fulfillment-service` **không crash**, từ chối message (`nack`), đẩy số đếm `nacked_dlq` lên.
2. Panel **`Fulfillment DLQ (nacked_dlq)`** trên Grafana chuyển từ xanh sang **đỏ**.
3. Sau 5 lần retry (`max_delivery_attempts = 5`), message được chuyển sang `booking-events-dlq` và bạn đọc được trace liên kết từ `/pay` sang `fulfillment-service` trên Jaeger!

### Bước 1 — Phá: Tạo booking với `simulateFailure: true` rồi thanh toán (`/pay`)

`booking-service` lưu cờ `simulateFailure: true` vào `BookingRecord` (giữ trạng thái `PENDING_PAYMENT` bình thường, không ngắt `runHoldSaga`). Khi bạn gọi `/pay`, `booking-service` chuyển sang `CONFIRMED` và publish `booking.confirmed` lên Pub/Sub; `fulfillment-service` đọc được cờ này và deterministically `nack()` để Pub/Sub retry 5 lần rồi đẩy sang `booking-events-dlq`:

```powershell
# 1. Lấy combo offerId hợp lệ
$search = Invoke-RestMethod "http://localhost:3001/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo"
$offerId = $search.offers[0].offerId

# 2. Tạo booking với simulateFailure = true (trả HTTP 201 PENDING_PAYMENT)
$dlqBookingBody = @{
  offerId         = $offerId
  simulateFailure = $true
  guest = @{
    fullName       = "Pham Minh Duc"
    email          = "duc.pham@example.com"
    passportNumber = "VN44556677"
  }
} | ConvertTo-Json -Depth 4

$dlqBk = Invoke-RestMethod -Method POST -Uri "http://localhost:3002/api/v1/bookings" `
  -Headers @{ "Idempotency-Key" = "dlq-drill-$(Get-Random)" } `
  -ContentType "application/json" -Body $dlqBookingBody
$dlqBookingId = $dlqBk.bookingId

# 3. Thanh toán -> publish booking.confirmed kèm traceparent để fulfillment-service nack 5 lần -> DLQ
$paidDlq = Invoke-RestMethod -Method POST -Uri "http://localhost:3002/api/v1/bookings/$dlqBookingId/pay"
Write-Host "Đã xác nhận booking lỗi: $dlqBookingId ($($paidDlq.status)) -> chờ nack vào booking-events-dlq" -ForegroundColor Yellow
```

### Bước 2 — Quan sát metric, Grafana & Jaeger

Đợi ~10–20 giây để `fulfillment-service` nack và Prometheus scrape (chu kỳ 15s):

```powershell
# 1. Truy vấn trực tiếp PromQL từ Prometheus
$q = [Uri]::EscapeDataString('sum(ota_fulfillment_messages_total{outcome="nacked_dlq"})')
Invoke-RestMethod "http://localhost:9090/api/v1/query?query=$q" | ConvertTo-Json -Depth 5

# 2. Xem log có cấu trúc JSON của fulfillment-service (chỉ thấy nacking, không crash!)
kubectl --kubeconfig .kube\floci-gke.yaml logs -n ota deployment/fulfillment-service --tail=20
```

Mở giao diện trực quan:
- **Grafana (`http://localhost:3000`):** Mở **`Traveloka OTA Overview`** -> panel **`Fulfillment DLQ (nacked_dlq)`** chuyển **ĐỎ** (`>= 1`).
- **Jaeger (`http://localhost:16686`):** Chọn Service `booking-service` -> **Find Traces** -> mở trace `POST /api/v1/bookings/:id/pay` (của `$dlqBookingId`) để xem span con `fulfillment.process_message` trên `fulfillment-service` lặp lại theo từng lần retry!

### Bước 3 — Dọn dẹp các tiến trình port-forward

Khi hoàn tất buổi thực hành:

```powershell
Get-Process kubectl -ErrorAction SilentlyContinue | Stop-Process -Force
```

> Nếu muốn dọn toàn bộ lab trên máy: xóa các namespace trong GKE hoặc chạy `terraform -chdir=infra\terraform\envs\floci-local destroy -auto-approve` và `docker compose -f docker\compose.yaml down`.
