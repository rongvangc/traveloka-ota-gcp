# Traveloka OTA Mini-Platform trên GCP (Local với `floci-gcp`)

Hệ thống mô phỏng nền tảng đặt vé/khách sạn trực tuyến kiểu **Traveloka (OTA)** gồm 4 microservices Node.js 24 / TypeScript, triển khai hạ tầng hoàn chỉnh bằng **Terraform** trên **10 dịch vụ GCP** (mô phỏng cục bộ 100% miễn phí bằng **`floci/floci-gcp:latest`**, bao gồm **GKE thật chạy trên `rancher/k3s`**), đóng gói Kubernetes thuần **Kustomize (không dùng Helm)**, tự động hóa CI/CD lên **public GHCR** bằng **GitHub Actions**, và tích hợp đầy đủ **Observability** (OpenTelemetry Collector, Jaeger, Prometheus, Grafana).

- **GitHub Repository (public):** `https://github.com/rongvangc/traveloka-ota-gcp`
- **Container Images (public GHCR, không cần `imagePullSecrets`):**
  - `ghcr.io/rongvangc/ota-mock-suppliers:latest`
  - `ghcr.io/rongvangc/ota-search-service:latest`
  - `ghcr.io/rongvangc/ota-booking-service:latest`
  - `ghcr.io/rongvangc/ota-fulfillment-service:latest`
- **Floci UI:** `http://localhost:4500` *(chạy sẵn cùng stack trong `docker/compose.yaml` qua container `ota-floci-ui`)*
- **Floci API & Health:** `http://localhost:4588/_floci/health`

---

## Kiến trúc tổng thể

```mermaid
flowchart LR
  User["Client / PowerShell"] -->|"/api/v1/search, /api/v1/bookings"| Ing["Ingress (ota-api-ingress)"]
  Ing --> Search["search-service (:3001)"]
  Ing --> Booking["booking-service (:3002)"]

  Search -->|"X-Supplier-Key + Circuit Breaker"| Mock["mock-suppliers (:4000)"]
  Booking -->|"Saga Hold/Confirm/Cancel"| Mock
  Booking -->|"Pub/Sub booking-events"| Fulfill["fulfillment-service (:3003)"]

  Search --> Secrets["Secret Manager"]
  Search --> FS["Firestore (gRPC)"]
  Booking --> Secrets
  Booking --> FS
  Booking --> KMS["Cloud KMS (PII + Sign)"]
  Booking --> Tasks["Cloud Tasks (STUB) + Scheduler (CRON)"]
  Fulfill --> FS
  Fulfill --> KMS
  Fulfill --> GCS["GCS (ota-vouchers / signed URL)"]
  Fulfill --> Log["Cloud Logging -> Sink -> GCS"]
  Fulfill -.->|"nack x5"| DLQ["Pub/Sub DLQ"]

  Search -.->|"OTLP :4318"| Otel["OTel Collector"]
  Booking -.->|"OTLP :4318"| Otel
  Fulfill -.->|"OTLP :4318"| Otel
  Otel --> Jaeger["Jaeger (:16686)"]
  Prom["Prometheus (:9090)"] -.->|"scrape /metrics"| Search
  Prom -.-> Booking
  Prom -.-> Fulfill
  Prom -.-> Mock
  Grafana["Grafana (:3000)"] --> Prom
  Grafana --> Jaeger
```

## Cấu trúc thư mục

```text
traveloka-ota-gcp/
├── .github/workflows/ci.yml        # GitHub Actions CI/CD (4 jobs, GHCR public)
├── docker/compose.yaml             # Chạy trọn bộ 6 containers: floci-gcp (:4588), floci-ui (:4500) + 4 microservices
├── services/                       # npm workspaces (Node 24 + TypeScript + Fastify 5)
│   ├── shared/                     # @ota/shared: GCP adapters, SecretCacheClient, OTel, /metrics
│   ├── mock-suppliers/             # (:4000) Kho hotel/flight + /admin/faults chaos injection
│   ├── search-service/             # (:3001) Tìm kiếm + Circuit Breaker + Graceful Degradation
│   ├── booking-service/            # (:3002) Idempotency + Mini-Saga + KMS PII + Expiry fallback
│   └── fulfillment-service/        # (:3003) Pub/Sub consumer + Voucher ký KMS + GCS + Audit Sink
├── infra/terraform/
│   ├── modules/                    # 9 modules: gke, storage, pubsub, firestore, secrets, kms, iam, tasks-scheduler, logging
│   └── envs/floci-local/           # Root stack trỏ vào http://localhost:4588 (34 resources bao gồm GKE)
├── k8s/
│   ├── base/                       # Namespace, ConfigMap, 4 Deployments/Services, Ingress, HPA, NetworkPolicy
│   ├── overlays/floci-gke/         # Bridge floci-service.yaml (EndpointSlice) + patch trỏ http://floci-gcp:4588
│   ├── overlays/ci/                # Tag ci-validate phục vụ kubeconform trên CI
│   └── observability/              # OTel Collector, Jaeger, Prometheus, Grafana (9-panel dashboard)
├── scripts/
│   ├── env.ps1                     # Nạp biến môi trường gcloud/SDK cho Windows PowerShell 5.1
│   ├── bootstrap-floci.ps1         # Khởi tạo nhanh resources GCP trên floci-gcp (cho Docker Compose)
│   ├── e2e-smoke.ps1               # Kiểm tra smoke E2E toàn luồng OTA
│   ├── verify-floci-capabilities.ps1 # Kiểm tra trực tiếp 10 dịch vụ floci-gcp + GKE hard gate
│   └── gke-kubeconfig.ps1          # Tạo .kube/floci-gke.yaml (path mode, không cần gke-gcloud-auth-plugin)
└── docs/
    ├── floci-compatibility.md      # Ma trận tương thích floci-gcp 0.16.0 đã kiểm chứng live
    └── guides/                     # 5 hướng dẫn học tập tăng dần (tiếng Việt + PowerShell 5.1)
```

---

## Quickstart (Windows PowerShell 5.1)

Mở PowerShell tại thư mục gốc repository (`C:\Users\Sinh_\Projects\traveloka-ota-gcp`):

```powershell
# 1. Khởi động floci-gcp (:4588), floci-ui (:4500) và 4 microservices (:4000, :3001, :3002, :3003)
docker compose -f docker\compose.yaml up -d

# 2. Nạp biến môi trường cho gcloud & GCP SDKs (dùng dot-source)
. .\scripts\env.ps1

# 3. Bootstrap resources lần đầu (nếu chưa chạy Terraform) và khởi động lại fulfillment-service
.\scripts\bootstrap-floci.ps1
docker compose -f docker\compose.yaml restart fulfillment-service

# 4. Kiểm tra floci-gcp và chạy E2E smoke test
Invoke-RestMethod http://localhost:4588/_floci/health
.\scripts\e2e-smoke.ps1
```

Mở giao diện theo dõi:
- **Floci UI:** `http://localhost:4500`
- **Floci Health JSON:** `http://localhost:4588/_floci/health`

Chạy nhanh bài kiểm tra code cục bộ:

```powershell
npm --prefix services run typecheck
npm --prefix services run test:unit
npm --prefix services run build
```

Dựng hạ tầng Terraform (10 dịch vụ GCP trên `floci-gcp`):

```powershell
terraform -chdir=infra\terraform\envs\floci-local init
terraform -chdir=infra\terraform\envs\floci-local apply -auto-approve
.\scripts\gke-kubeconfig.ps1
kubectl --kubeconfig .kube\floci-gke.yaml get nodes
```

Triển khai toàn bộ stack lên GKE (`rancher/k3s`) bằng thuần Kustomize:

```powershell
kubectl --kubeconfig .kube\floci-gke.yaml apply -k k8s\observability
kubectl --kubeconfig .kube\floci-gke.yaml apply -k k8s\overlays\floci-gke
kubectl --kubeconfig .kube\floci-gke.yaml get pods -n ota
kubectl --kubeconfig .kube\floci-gke.yaml get pods -n observability
```

> [!TIP]
> Toàn bộ tên tài nguyên GCP (`ota-vouchers`, `ota-audit-logs`, `booking-events`, `booking-events-fulfillment`, `booking-events-dlq`, `ota-keyring`, `ota-pii-key`, `ota-voucher-sign-key`, `booking-expiry-queue`, `fulfillment-sa@floci-local.iam.gserviceaccount.com`) đã được **đồng bộ 100%** giữa `services/shared/src/gcp/config.ts`, `docker/compose.yaml`, `k8s/base/configmap.yaml` và `infra/terraform/envs/floci-local/`.

---

## Lộ trình 5 bài học thực hành (tiếng Việt)

Đọc tuần tự từ 01 đến 05 — mỗi bài đều có mục tiêu, sơ đồ kiến trúc, lệnh Windows PowerShell 5.1 copy-paste chạy ngay, và **1 bài tập phá/sửa thực chiến**:

1. **[Bài 01 — Microservices & Docker Multi-stage](docs/guides/01-microservices-and-docker.md)**
   Thiết kế 4 services Fastify 5, Circuit Breaker, mini-Saga, Dockerfile non-root Node 24; bài tập thực chiến bật fault injection qua `POST /admin/faults`.
2. **[Bài 02 — Hạ tầng GCP bằng Terraform trên `floci-gcp`](docs/guides/02-terraform-gcp-infra.md)**
   9 Terraform modules cho 10 dịch vụ GCP, Least Privilege IAM, các quirk thực tế của `floci-gcp 0.16.0`; bài tập thực chiến xoay Secret `hotel-supplier-api-key`.
3. **[Bài 03 — GitHub Actions CI/CD & Public GHCR](docs/guides/03-github-actions-cicd.md)**
   Pipeline 4 jobs miễn phí hoàn toàn (`lint-and-unit`, `integration-and-iac`, `k8s-validate`, `build-and-push`) với `floci-gcp` service container và `kubeconform`; bài tập thực chiến phá và debug CI.
4. **[Bài 04 — Vận hành GKE với thuần Kustomize](docs/guides/04-gke-kustomize-operations.md)**
   Kết nối `rancher/k3s` qua `scripts/gke-kubeconfig.ps1`, Ingress, HPA, NetworkPolicy, `RollingUpdate` zero-downtime (không Helm); bài tập thực chiến phá `readinessProbe` và rollback.
5. **[Bài 05 — Observability trên GKE (OTel, Jaeger, Prometheus, Grafana)](docs/guides/05-observability-on-gke.md)**
   Trace xuyên suốt Pub/Sub bằng W3C `traceparent`, scrape `/metrics`, dashboard `Traveloka OTA Overview` 9 panels; bài tập thực chiến bắn lỗi DLQ và truy vết trace trên Jaeger/Grafana.

## Tài liệu tham khảo nội bộ

- [Ma trận tương thích `floci-gcp 0.16.0` (đã kiểm chứng live)](docs/floci-compatibility.md)
- [Workflow GitHub Actions CI/CD](.github/workflows/ci.yml)
