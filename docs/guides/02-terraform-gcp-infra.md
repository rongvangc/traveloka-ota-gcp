# Bài 02: Hạ tầng GCP bằng Terraform trên `floci-gcp`

## 1. Mục tiêu học & kiến trúc tóm tắt

Sau bài này, bạn sẽ nắm vững:

- Cách chia nhỏ **9 Terraform modules** trong `infra/terraform/modules/` để quản lý **10 dịch vụ GCP** qua root environment `infra/terraform/envs/floci-local/`:
  1. `modules/gke` -> `ota-gke-cluster` (được điều khiển bằng cờ `var.enable_gke`: `true` ở local với `rancher/k3s`, `false` trên CI không có `docker.sock`).
  2. `modules/storage` -> `ota-vouchers` (versioning + uniform access) và `ota-audit-logs`.
  3. `modules/pubsub` -> Topic `booking-events`, DLQ topic `booking-events-dlq`, subscription `booking-events-fulfillment` (`max_delivery_attempts = 5`) và `booking-events-audit`.
  4. `modules/firestore` -> `(default)` Native DB (guarded bởi `var.enable_firestore_resource`, mặc định `false` trong `floci-local/terraform.tfvars`).
  5. `modules/secrets` -> `hotel-supplier-api-key` và `flight-supplier-api-key` (giá trị dev khớp `mock-suppliers`: `dev-hotel-supplier-key`, `dev-flight-supplier-key`).
  6. `modules/kms` -> Keyring `ota-keyring` (`us-central1`), symmetric key `ota-pii-key` (`ENCRYPT_DECRYPT`, xoay 90 ngày) và asymmetric key `ota-voucher-sign-key` (`RSA_SIGN_PKCS1_2048_SHA256`).
  7. `modules/iam` -> 3 Service Accounts tách quyền tối thiểu (**Least Privilege**): `search-sa`, `booking-sa`, `fulfillment-sa` (điều khiển bởi `var.enable_iam_bindings = true` và `var.enable_kms_iam_bindings = false` trên `floci-gcp 0.16.0` do KMS CryptoKey `:getIamPolicy` / `:setIamPolicy` trả HTTP `404`).
  8. `modules/tasks-scheduler` -> Cloud Tasks queue `booking-expiry-queue` và Cloud Scheduler job `booking-reconcile-job` (`*/5 * * * *` gọi `http://booking-service:3002/internal/reconcile`).
  9. `modules/logging` -> Project log sink `ota-booking-audit-sink` lọc `logName:"ota-booking-audit"` đẩy JSON sang GCS `ota-audit-logs` (`roles/storage.objectCreator` điều khiển bởi `var.enable_sink_bucket_iam = true`).
- Tổng cộng **`34` resources** đã kiểm chứng `terraform apply` thành công live trên `floci-gcp 0.16.0` (bao gồm cả GKE `ota-gke-cluster`).
- Hiểu rõ các **điểm khác biệt (quirks) đã kiểm chứng thực tế trên `floci-gcp 0.16.0` & `hashicorp/google v6.50.0`** (nguồn: [docs/floci-compatibility.md](../floci-compatibility.md)):

| Dịch vụ | Trạng thái | Quirk thực tế & cách xử lý trong repo |
|---|---|---|
| **Firestore** | `PASS` *(gRPC-only)* | REST `/databases` và `/documents` đều trả `HTTP 404` -> dùng `FIRESTORE_EMULATOR_HOST=localhost:4588` (gRPC) và đặt `enable_firestore_resource = false` trong `terraform.tfvars`. |
| **Secret Manager** | `PASS` *(thiếu CRC32C)* | `versions/latest:access` không trả `payload.dataCrc32c` -> `services/shared/src/gcp/secrets.ts` dùng REST trực tiếp và không ép kiểm tra CRC32C. |
| **Cloud KMS** | `PASS` *(vĩnh viễn khi destroy)* | Mã hóa/giải mã/ký hoạt động đầy đủ; nhưng `:getIamPolicy`/`:setIamPolicy` trả `HTTP 404` (`enable_kms_iam_bindings = false`). Giống GCP thật, **KMS key là vĩnh viễn và không bị xóa khi chạy `terraform destroy`**. |
| **Cloud Tasks** | `STUB` | CRUD queue/task và `:run` trả `200`, nhưng **không tự bắn HTTP callback** -> `booking-service` vẫn gọi API thật và kèm fallback timer nội bộ + Cloud Scheduler reconcile. |
| **Cloud Scheduler** | `PASS` | `ScheduleDispatcher` chạy mỗi 10 giây, cả `:run` lẫn cron tự động đều bắn HTTP POST thật tới container trong `ota-net`. |
| **GKE (`container`)** | `PASS` *(Windows DNS)* | `http://container.localhost:4588/` lỗi DNS trên PowerShell 5.1 và `gcloud` Python -> dùng **path mode** `http://localhost:4588/container/` trong `providers.tf` (vì `hashicorp/google v6.50.0` tự nối `v1/`) và `http://localhost:4588/container/` trong `scripts/env.ps1`. |
| **Pub/Sub Sub IAM** | `PASS` *(provider alias)* | `hashicorp/google v6.50.0` tự nối `v1/` vào `pubsub_custom_endpoint` riêng ở `google_pubsub_subscription_iam_member`, nên `providers.tf` khai báo thêm alias `pubsub_sub_iam` (`${var.floci_endpoint}/`). |

> [!NOTE]
> Mở **Floci UI** tại `http://localhost:4500` (chạy sẵn qua container `ota-floci-ui` trong `docker/compose.yaml`) để quan sát trực quan các resource vừa tạo, và `http://localhost:4588/_floci/health` để kiểm tra sức khỏe API.

### Đồng bộ tên resource đã hoàn tất

Toàn bộ biến môi trường và giá trị mặc định trong `services/shared/src/gcp/config.ts`, `docker/compose.yaml`, `k8s/base/configmap.yaml`, và `infra/terraform/envs/floci-local/main.tf` **đã khớp 100%**:

| Biến môi trường | Giá trị chuẩn (đồng bộ xuyên suốt repo) |
|---|---|
| `GCS_VOUCHER_BUCKET` | `ota-vouchers` |
| `GCS_AUDIT_BUCKET` | `ota-audit-logs` |
| `PUBSUB_BOOKING_TOPIC` | `booking-events` |
| `PUBSUB_FULFILLMENT_SUB` | `booking-events-fulfillment` |
| `PUBSUB_DLQ_TOPIC` *(Terraform)* | `booking-events-dlq` |
| `KMS_KEY_RING` | `ota-keyring` |
| `KMS_PII_KEY` | `ota-pii-key` |
| `KMS_SIGN_KEY` | `ota-voucher-sign-key` |
| `CLOUD_TASKS_QUEUE` | `booking-expiry-queue` |
| `SIGNER_SERVICE_ACCOUNT` | `fulfillment-sa@floci-local.iam.gserviceaccount.com` |

---

## 2. Lệnh Windows PowerShell 5.1 thực hành (copy-paste ngay)

### Bước 1: Xác nhận `floci-gcp`, `terraform` và biến môi trường

```powershell
# Kiểm tra Terraform (1.11.4 tại C:\Users\Sinh_\bin\terraform.exe)
terraform version

# Khởi động floci-gcp nếu chưa chạy và nạp biến môi trường
docker compose -f docker\compose.yaml up -d
. .\scripts\env.ps1
Invoke-RestMethod http://localhost:4588/_floci/health
```

### Bước 2: Format check, init, validate và plan

```powershell
$tfDir = "infra\terraform\envs\floci-local"

# Kiểm tra format chuẩn toàn bộ modules & envs
terraform -chdir=$tfDir fmt -check -recursive ..\..

# Khởi tạo provider hashicorp/google (~> 6.0)
terraform -chdir=$tfDir init

# Kiểm tra cú pháp và liên kết giữa 9 modules
terraform -chdir=$tfDir validate

# Xem trước kế hoạch tạo tài nguyên (dùng terraform.tfvars)
terraform -chdir=$tfDir plan
```

**Kết quả kỳ vọng:** `Success! The configuration is valid.` và `Apply complete! Resources: 34 added` (GKE `ota-gke-cluster`, GCS, Pub/Sub + DLQ, Secrets, KMS, IAM, Tasks, Scheduler, Logging Sink). Lưu ý nếu bạn chạy `terraform destroy`, **các KMS key (`ota-pii-key`, `ota-voucher-sign-key`) là vĩnh viễn giống GCP thật** nên sẽ không bị xóa khỏi emulator.

### Bước 3: Apply và xem Outputs

> Mẹo: nếu máy chạy trong môi trường không có `docker.sock` (giống GitHub Actions CI), thêm `-var="enable_gke=false"`.

```powershell
terraform -chdir=$tfDir apply -auto-approve

# Xuất toàn bộ output theo cấu trúc outputs.tf
terraform -chdir=$tfDir output

# Kiểm tra danh sách output cụ thể
terraform -chdir=$tfDir output -json | ConvertFrom-Json | Format-List
```

Các output chính từ `infra/terraform/envs/floci-local/outputs.tf`:
- `gke_cluster_name`, `gke_endpoint`, `gke_ca_certificate`
- `voucher_bucket`, `audit_bucket`
- `booking_topic`, `dlq_topic`, `fulfillment_subscription`
- `kms_pii_key_id`, `kms_sign_key_id`
- `service_accounts` (`search`, `booking`, `fulfillment`)

### Bước 4: Kiểm chứng nhanh bằng `gcloud` (nhờ `scripts/env.ps1` dùng path mode)

```powershell
# Đã override CLOUDSDK_API_ENDPOINT_OVERRIDES_CONTAINER = http://localhost:4588/container/
gcloud container clusters list --region=us-central1
gcloud pubsub topics list
gcloud secrets list
```

---

## 3. Bài tập phá/sửa thực chiến: Xoay Secret Key (`hotel-supplier-api-key`) & tự động làm mới cache

**Tình huống:** Đội bảo mật vừa xoay khóa API của nhà cung cấp khách sạn trên Secret Manager từ `dev-hotel-supplier-key` sang `rotated-hotel-key-v2`, nhưng các pod `search-service` và `booking-service` vẫn đang giữ khóa cũ trong bộ nhớ (`SecretCacheClient` có TTL mặc định 60 giây).

Mục tiêu của bạn: hiểu cơ chế `getSecret()` -> nhận `401` từ `mock-suppliers` -> tự động gọi `invalidate()` -> lấy version `latest` mới và retry 1 lần mà không cần khởi động lại pod!

### Bước 1 — Đọc phiên bản hiện tại của Secret trên `floci-gcp`

```powershell
$headers = @{ Authorization = "Bearer floci" }
$accessUrl = "http://localhost:4588/v1/projects/floci-local/secrets/hotel-supplier-api-key/versions/latest:access"

$current = Invoke-RestMethod -Uri $accessUrl -Headers $headers
$decoded = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($current.payload.data))
Write-Host "Current secret value: $decoded"
Write-Host "dataCrc32c present? $($null -ne $current.payload.dataCrc32c)"
```

*(Bạn sẽ thấy `dataCrc32c present? False` — đúng quirk đã ghi nhận trong `docs/floci-compatibility.md`!)*

### Bước 2 — Phá có chủ đích: Thêm version `latest` mới (gây lệch với `mock-suppliers`)

```powershell
$newB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("rotated-hotel-key-v2"))
$body = @{ payload = @{ data = $newB64 } } | ConvertTo-Json -Depth 4

Invoke-RestMethod -Method POST `
  -Uri "http://localhost:4588/v1/projects/floci-local/secrets/hotel-supplier-api-key:addVersion" `
  -Headers $headers -ContentType "application/json" -Body $body

# Kiểm tra lại versions/latest:access -> phải trả 'rotated-hotel-key-v2'
$after = Invoke-RestMethod -Uri $accessUrl -Headers $headers
[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($after.payload.data))
```

### Bước 3 — Quan sát hành vi của hệ thống & drift

1. Nếu gọi `search-service` (khi `mock-suppliers` vẫn đang dùng `dev-hotel-supplier-key`):
   - Lần đầu `search-service` dùng key cũ trong cache -> `mock-suppliers` vẫn trả `200` cho đến khi cache hết TTL hoặc bạn xoay key trên `mock-suppliers`.
   - Khi cache hết hạn (60s), `search-service` đọc `rotated-hotel-key-v2` -> `mock-suppliers` trả `401` -> `SupplierClient` in log warning `"Supplier returned 401; invalidating secret cache and retrying once"`, gọi `secrets.invalidate('hotel-supplier-api-key')`, thử lại đúng 1 lần rồi báo `auth_error` (`degradedSuppliers: ["hotel"]`).
2. Ngược lại, nếu bạn xoay `mock-suppliers` sang `rotated-hotel-key-v2` trước (Zero-downtime rotation chuẩn!), lần đầu gặp `401`, `search-service` tự gọi `invalidate()`, tải `rotated-hotel-key-v2` mới và **retry thành công `200`** ngay trong request đó!

### Bước 4 — Sửa & đưa trạng thái về khớp với Terraform

Khôi phục giá trị `dev-hotel-supplier-key` thành phiên bản `latest` (hoặc cập nhật `hotel_supplier_api_key` trong `terraform.tfvars` rồi chạy `terraform apply`):

```powershell
$restoreB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("dev-hotel-supplier-key"))
$restoreBody = @{ payload = @{ data = $restoreB64 } } | ConvertTo-Json -Depth 4

Invoke-RestMethod -Method POST `
  -Uri "http://localhost:4588/v1/projects/floci-local/secrets/hotel-supplier-api-key:addVersion" `
  -Headers $headers -ContentType "application/json" -Body $restoreBody

# Xem trạng thái Terraform có cần điều chỉnh gì không
terraform -chdir=infra\terraform\envs\floci-local plan
```

> Lưu ý: trong thực tế sản xuất, **không** chạy lệnh xoay secret bằng tay trên console lâu dài — luôn quản lý phiên bản/quy trình rotation qua Terraform hoặc External Secrets Operator, và đảm bảo ứng dụng đọc `latest` có cache invalidation khi gặp `401` như `@ota/shared`.
