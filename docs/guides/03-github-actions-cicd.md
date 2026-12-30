# Bài 03: GitHub Actions CI/CD & Public GHCR

## 1. Mục tiêu học & kiến trúc tóm tắt

Sau bài này, bạn sẽ hiểu rõ thiết kế pipeline **100% miễn phí** trong [.github/workflows/ci.yml](../../.github/workflows/ci.yml):

```mermaid
flowchart LR
  Push["Push / PR vào main"] --> J1["1. lint-and-unit (Node 24)"]
  Push --> J2["2. integration-and-iac (floci-gcp + Terraform)"]
  Push --> J3["3. k8s-validate (kubectl + kubeconform)"]
  J1 --> J4["4. build-and-push (matrix 4 services -> ghcr.io)"]
  J2 --> J4
  J3 --> J4
```

### Chi tiết 4 jobs

| Job | Mục đích | Điểm kỹ thuật đáng chú ý |
|---|---|---|
| **`lint-and-unit`** | Kiểm tra chất lượng code TypeScript | `Node 24`, cache `services/package-lock.json`, chạy `npm ci`, `typecheck`, `test:unit`, `build`. |
| **`integration-and-iac`** | Kiểm thử IaC + tích hợp GCP thật | Dùng `services: floci-gcp` (`floci/floci-gcp:latest`, port `4588:4588`, `FLOCI_GCP_STORAGE_MODE=memory`), đợi `/_floci/health`, cài Terraform `1.11.4`, chạy `fmt -check`, `init -upgrade`, `validate`, `apply -auto-approve -var="enable_gke=false"`, rồi chạy `npm run test:integration`! |
| **`k8s-validate`** | Xác thực manifest Kustomize thuần (không Helm) | Cài `kubectl` + `kubeconform v0.6.7`, render và kiểm tra schema cả 3 đích: `k8s/overlays/floci-gke`, `k8s/overlays/ci`, `k8s/observability`. |
| **`build-and-push`** | Build & đẩy Docker image lên **public GHCR** | Chỉ chạy khi `push` lên `refs/heads/main` sau khi cả 3 job trên pass; cấp quyền `packages: write`; dùng `matrix` cho 4 services; cache layer qua GitHub Actions (`type=gha`); đẩy 2 tags `:sha-${{ github.sha }}` và `:latest` tới `ghcr.io/rongvangc/ota-<service>`. |

### Vì sao CI dùng `-var="enable_gke=false"`?

Trên runner `ubuntu-latest` của GitHub Actions, service container `floci-gcp` **không được mount `/var/run/docker.sock`**, nên nó không thể spawn container `rancher/k3s` lồng bên trong. Việc tách biến `enable_gke` cho phép CI kiểm chứng toàn bộ 9 dịch vụ GCP còn lại (GCS, Pub/Sub + DLQ, Secrets, KMS, IAM, Tasks, Scheduler, Logging Sink) miễn phí trong vài chục giây, còn GKE được kiểm chứng ở máy local qua `docker/compose.yaml`.

### Public GHCR & không cần `imagePullSecrets`

Repository `github.com/rongvangc/traveloka-ota-gcp` là **public**. Sau lần push đầu tiên, vào GitHub -> **Packages** -> chọn từng package `ota-mock-suppliers`, `ota-search-service`, `ota-booking-service`, `ota-fulfillment-service` -> **Package settings** -> đổi visibility sang **Public**. Khi đó cluster GKE / k3s kéo image trực tiếp mà **không cần `imagePullSecrets`**.

---

## 2. Lệnh Windows PowerShell 5.1 thực hành (mô phỏng toàn bộ CI tại máy local)

Trước khi `git push`, bạn có thể chạy lại đúng từng cổng kiểm tra của 3 job đầu tiên ngay trên PowerShell 5.1:

### Bước 1: Kiểm tra YAML của workflow CI

```powershell
python -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml', encoding='utf-8')); print('ci.yml YAML OK')"
```

### Bước 2: Mô phỏng Job 1 (`lint-and-unit`)

```powershell
npm --prefix services run typecheck
npm --prefix services run test:unit
npm --prefix services run build
```

### Bước 3: Mô phỏng Job 2 (`integration-and-iac`)

```powershell
# Đảm bảo floci-gcp đang chạy và khỏe
Invoke-RestMethod http://localhost:4588/_floci/health

# Chạy Terraform với đúng cờ của CI (enable_gke=false)
terraform -chdir=infra\terraform\envs\floci-local fmt -check -recursive ..\..
terraform -chdir=infra\terraform\envs\floci-local validate
terraform -chdir=infra\terraform\envs\floci-local plan -var="enable_gke=false"

# Chạy integration tests trỏ vào floci-gcp
. .\scripts\env.ps1
npm --prefix services run test:integration
```

### Bước 4: Mô phỏng Job 3 (`k8s-validate`)

Nếu bạn đã cài `kubectl`:

```powershell
kubectl kustomize k8s\overlays\floci-gke | Out-Null; Write-Host "floci-gke OK (exit=$LASTEXITCODE)"
kubectl kustomize k8s\overlays\ci | Out-Null; Write-Host "ci OK (exit=$LASTEXITCODE)"
kubectl kustomize k8s\observability | Out-Null; Write-Host "observability OK (exit=$LASTEXITCODE)"
```

Nếu máy chưa cài `kubectl`, dùng container `kustomize` chính chủ trên Docker:

```powershell
$repoRoot = (Get-Location).Path
docker run --rm -v "${repoRoot}:/work" -w /work registry.k8s.io/kustomize/kustomize:v5.6.0 build k8s/overlays/floci-gke | Out-Null; Write-Host "floci-gke exit=$LASTEXITCODE"
docker run --rm -v "${repoRoot}:/work" -w /work registry.k8s.io/kustomize/kustomize:v5.6.0 build k8s/overlays/ci | Out-Null; Write-Host "ci exit=$LASTEXITCODE"
docker run --rm -v "${repoRoot}:/work" -w /work registry.k8s.io/kustomize/kustomize:v5.6.0 build k8s/observability | Out-Null; Write-Host "observability exit=$LASTEXITCODE"
```

### Bước 5: Xem trạng thái GitHub Actions bằng `gh` CLI (sau khi bạn push)

```powershell
# Liệt kê các lần chạy workflow gần nhất
gh run list --repo rongvangc/traveloka-ota-gcp --limit 5

# Xem log của job bị lỗi gần nhất (nếu có)
# gh run view <RUN_ID> --repo rongvangc/traveloka-ota-gcp --log-failed
```

---

## 3. Bài tập phá/sửa thực chiến: Cố tình phá `terraform fmt` & schema K8s để học đọc lỗi CI

**Tình huống:** Một PR vô tình đẩy code Terraform lệch thụt lề và một Deployment có sai chính tả tên field (`repliicas` thay vì `replicas`). Bạn sẽ tạo lỗi có chủ đích trên file tạm / bản sao, tự bắt lỗi bằng đúng lệnh của CI, rồi dọn sạch không ảnh hưởng repo chính.

### Bước 1 — Phá: Thử validate một manifest Kubernetes sai schema

```powershell
$badYaml = @"
apiVersion: apps/v1
kind: Deployment
metadata:
  name: broken-demo
  namespace: ota
spec:
  repliicas: 2
  selector:
    matchLabels:
      app: broken-demo
  template:
    metadata:
      labels:
        app: broken-demo
    spec:
      containers:
        - name: app
          image: ghcr.io/rongvangc/ota-search-service:latest
"@

$badPath = Join-Path $env:TEMP "bad-deploy.yaml"
Set-Content -Path $badPath -Value $badYaml -Encoding UTF8

# Chạy kubeconform qua Docker để xem nó bắt lỗi 'repliicas' thế nào
docker run --rm -v "${env:TEMP}:/manifests:ro" ghcr.io/yannh/kubeconform:v0.6.7 -summary -strict -ignore-missing-schemas /manifests/bad-deploy.yaml
Write-Host "kubeconform exit code: $LASTEXITCODE" -ForegroundColor Yellow
```

**Kết quả kỳ vọng:** `kubeconform` báo lỗi `additionalProperties 'repliicas' not allowed` (hoặc thiếu trường bắt buộc) và trả exit code khác `0` -> trên GitHub Actions, job `k8s-validate` sẽ chuyển đỏ và **chặn job `build-and-push`** không cho đẩy image hỏng lên GHCR!

*(Lưu ý: với `-strict` phát hiện thêm trường thừa `repliicas`; trong CI mặc định dùng `-summary -ignore-missing-schemas` để bắt lỗi kiểu dữ liệu, cấu trúc API và trường bắt buộc — bạn có thể thử bỏ `selector` để xem cả hai chế độ đều bắt lỗi!)*

### Bước 2 — Phá: Kiểm tra `terraform fmt -check` với file tạm lệch format

```powershell
$tmpTfDir = Join-Path $env:TEMP "tf-fmt-demo"
New-Item -ItemType Directory -Path $tmpTfDir -Force | Out-Null
Set-Content -Path (Join-Path $tmpTfDir "main.tf") -Value 'variable "demo"{default="unformatted"}' -Encoding UTF8

terraform fmt -check -diff $tmpTfDir
Write-Host "terraform fmt exit code: $LASTEXITCODE" -ForegroundColor Yellow
```

**Kết quả kỳ vọng:** Exit code `3` và in ra diff yêu cầu thêm khoảng trắng chuẩn HCL.

### Bước 3 — Sửa & dọn dẹp

```powershell
# Tự động format lại file HCL cho chuẩn
terraform fmt $tmpTfDir
terraform fmt -check $tmpTfDir
Write-Host "Sau khi sua, exit code: $LASTEXITCODE" -ForegroundColor Green

# Xóa các file thử nghiệm trong %TEMP%
Remove-Item -Path $badPath -Force -ErrorAction SilentlyContinue
Remove-Item -Path $tmpTfDir -Recurse -Force -ErrorAction SilentlyContinue
```

> Bài học rút ra: Nhờ `needs: [lint-and-unit, integration-and-iac, k8s-validate]`, **không một Docker image lỗi nào** có thể bị push lên `ghcr.io/rongvangc/ota-*` nếu unit test, Terraform, tích hợp `floci-gcp`, hoặc Kustomize validation thất bại.
