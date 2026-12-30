# Bài 04: Vận hành GKE với thuần Kustomize (Zero Helm)

## 1. Mục tiêu học & kiến trúc tóm tắt

Sau bài này, bạn sẽ làm chủ cách triển khai và vận hành 4 microservices trên **GKE giả lập chạy `rancher/k3s` thật** thông qua **thuần Kustomize** (`kubectl apply -k` — không dùng Helm):

```mermaid
flowchart TB
  Win["Windows Host (kubectl + PowerShell 5.1)"] -->|"HTTPS localhost:6550 (CA từ k3s)"| K3S["rancher/k3s (ota-gke-cluster)"]
  subgraph K3S["Cluster GKE trên docker_ota-net"]
    subgraph NSOTA["Namespace: ota"]
      Ing["Ingress ota-api-ingress"]
      Search["search-service (:3001) + HPA"]
      Booking["booking-service (:3002) + HPA"]
      Fulfill["fulfillment-service (:3003)"]
      Mock["mock-suppliers (:4000) + NetworkPolicy"]
      Ing -->|"/api/v1/search"| Search
      Ing -->|"/api/v1/bookings"| Booking
      Search --> Mock
      Booking --> Mock
    end
    subgraph NSOBS["Namespace: observability"]
      Prom["Prometheus (:9090)"]
      Otel["OTel Collector (:4318)"]
      Jaeger["Jaeger (:16686)"]
      Grafana["Grafana (:3000)"]
    end
  end
  K3S -->|"http://floci-gcp:4588 (EndpointSlice 172.23.0.2)"| Floci["ota-floci-gcp (:4588)"]
```

### Các lớp bảo mật & vận hành đã cấu hình sẵn trong `k8s/`

- **Namespace isolation:** `ota` chứa ứng dụng nghiệp vụ, `observability` chứa telemetry stack.
- **Ingress tối giản ([k8s/base/ingress.yaml](../../k8s/base/ingress.yaml)):** Chỉ mở công khai `/api/v1/search` (`search-service:3001`) và `/api/v1/bookings` (`booking-service:3002`). **Tuyệt đối không** expose `/admin/faults` hay `/internal/*`. Bỏ trống `ingressClassName` để GKE thật (`gce`) hoặc cluster có Traefik tự chọn controller mặc định. *(Lưu ý live trên `floci-gcp 0.16.0`: `rancher/k3s` do `floci-gcp` spawn **tắt Traefik mặc định**, nên khi kiểm thử cục bộ hãy dùng `kubectl port-forward`, hoặc cài thêm Ingress controller nếu muốn gọi trực tiếp qua `ota-api-ingress`.)*
- **NetworkPolicy ([k8s/base/networkpolicy.yaml](../../k8s/base/networkpolicy.yaml)):** Pod `mock-suppliers` chỉ nhận lưu lượng TCP `:4000` từ `search-service`, `booking-service` (trong `ota`) và namespace `observability` (Prometheus scrape `/metrics`).
- **HPA ([k8s/base/hpa.yaml](../../k8s/base/hpa.yaml)):** Tự động scale `search-service` và `booking-service` từ `1` đến `4` replicas khi CPU đạt `70%`.
- **Pod hardening:** `runAsNonRoot: true`, `UID/GID 1000`, `readOnlyRootFilesystem: true` + volume `/tmp` (`emptyDir` 64Mi), `drop: [ALL]`, `seccompProfile: RuntimeDefault`, `automountServiceAccountToken: false`.
- **Zero-downtime RollingUpdate:** Cả 4 Deployments đặt `maxUnavailable: 0` và `maxSurge: 1`.
- **Kustomize overlays:**
  - `k8s/overlays/floci-gke/`: Chứa **`floci-service.yaml`** (`Service/floci-gcp` + `EndpointSlice/floci-gcp-1` trỏ tới IP bridge của `ota-floci-gcp`, mặc định `172.23.0.2:4588`) vì CoreDNS trong `k3s` không truy vấn được DNS nội bộ `127.0.0.11` của Docker; đồng thời patch `ota-config` trỏ in-cluster pods về `http://floci-gcp:4588` và sinh Secret `mock-suppliers-keys` cục bộ qua `secretGenerator` có hash tự động.
  - `k8s/overlays/ci/`: Gắn tag `:ci-validate` và placeholder secret cho kiểm tra `kubeconform`.

> [!NOTE]
> Mở **Floci UI** tại `http://localhost:4500` (container `ota-floci-ui` trong `docker/compose.yaml`) để theo dõi trạng thái tài nguyên `floci-gcp` song song với `kubectl`.

---

## 2. Lệnh Windows PowerShell 5.1 thực hành (copy-paste ngay)

### Bước 1: Sinh kubeconfig cô lập bằng `scripts/gke-kubeconfig.ps1`

Script này tự động đọc Terraform outputs trước, nếu thiếu sẽ fallback sang gọi `floci-gcp` GKE REST API bằng **path mode** (`http://localhost:4588/container/v1/...` để tránh lỗi DNS `container.localhost` trên Windows), rồi ghi `.kube\floci-gke.yaml` dùng static bearer token `floci` (không cần cài `gke-gcloud-auth-plugin`).

```powershell
# Đảm bảo Terraform đã apply GKE (enable_gke=true)
.\scripts\gke-kubeconfig.ps1

# Đặt biến tắt cho tiện gõ lệnh
$kc = ".kube\floci-gke.yaml"

# Kiểm tra kết nối API server & node k3s
kubectl --kubeconfig $kc get nodes -o wide
kubectl --kubeconfig $kc cluster-info
```

*(Mẹo nếu kiểm tra HTTPS endpoint trực tiếp bằng `curl.exe` trên Windows: thêm cờ `--ssl-no-revoke` để tránh lỗi `schannel: the revocation status is unknown` như ghi nhận ở `docs/floci-compatibility.md`.)*

### Bước 2: (Trước khi push GHCR) Import image local vào `k3s` containerd & kiểm tra IP `EndpointSlice`

Nếu 4 image `ghcr.io/rongvangc/ota-*:latest` chưa được push lên GHCR public, bạn có thể nạp trực tiếp image build cục bộ vào `containerd` bên trong container `k3s` do `floci-gcp` spawn:

```powershell
# Tìm tên container k3s đang chạy và IP bridge hiện tại của ota-floci-gcp
$k3sName = docker ps --filter "name=floci-gcp-gke-" --format "{{.Names}}" | Select-Object -First 1
$flociIp = docker inspect ota-floci-gcp --format "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"
Write-Host "k3s container: $k3sName | ota-floci-gcp IP: $flociIp"

# Nếu $flociIp khác '172.23.0.2', cập nhật trường addresses trong k8s\overlays\floci-gke\floci-service.yaml!

# Gắn tag & import 4 image đã build (từ docker compose build) vào k3s containerd
foreach ($svc in @('mock-suppliers','search-service','booking-service','fulfillment-service')) {
  docker tag "ota-${svc}:dev" "ghcr.io/rongvangc/ota-${svc}:latest"
  docker save "ghcr.io/rongvangc/ota-${svc}:latest" | docker exec -i $k3sName ctr images import -
}
```

### Bước 3: Xem trước YAML được Kustomize render ra

```powershell
kubectl kustomize k8s\overlays\floci-gke | Select-String -Pattern "^kind:|^  name:|image:" | Select-Object -First 40
```

### Bước 4: Áp dụng Observability và Ứng dụng OTA

```powershell
# 1. Triển khai observability trước để otel-collector sẵn sàng nhận trace
kubectl --kubeconfig $kc apply -k k8s\observability

# 2. Triển khai 4 microservices + ConfigMap + Secret + floci-service EndpointSlice + Ingress + HPA + NetworkPolicy
kubectl --kubeconfig $kc apply -k k8s\overlays\floci-gke

# 3. Đợi toàn bộ deployment rollout xong
kubectl --kubeconfig $kc rollout status deployment/mock-suppliers -n ota --timeout=120s
kubectl --kubeconfig $kc rollout status deployment/search-service -n ota --timeout=120s
kubectl --kubeconfig $kc rollout status deployment/booking-service -n ota --timeout=120s
kubectl --kubeconfig $kc rollout status deployment/fulfillment-service -n ota --timeout=120s

# 4. Quan sát toàn cảnh namespace ota
kubectl --kubeconfig $kc get all,ingress,hpa,networkpolicy,endpointslice -n ota
```

### Bước 5: Kiểm tra cấu hình Ingress & truy cập cục bộ bằng `port-forward`

```powershell
# Xác nhận Ingress chỉ mở 2 path công khai (/api/v1/search và /api/v1/bookings)
kubectl --kubeconfig $kc describe ingress ota-api-ingress -n ota

# Vì k3s do floci-gcp spawn tắt Traefik mặc định, dùng port-forward để test API cục bộ:
# kubectl --kubeconfig .kube\floci-gke.yaml -n ota port-forward svc/search-service 3001:3001
# kubectl --kubeconfig .kube\floci-gke.yaml -n ota port-forward svc/booking-service 3002:3002
```

---

## 3. Bài tập phá/sửa thực chiến: Phá Readiness Probe, quan sát RollingUpdate bảo vệ traffic, rồi Rollback

**Tình huống:** Một bản release mới cấu hình sai `readinessProbe.httpGet.path` thành `/readyz-broken`. Nhờ cấu hình `maxUnavailable: 0, maxSurge: 1` trong [k8s/base/search-service.yaml](../../k8s/base/search-service.yaml), Kubernetes sẽ **giữ nguyên pod cũ đang phục vụ traffic** và chặn rollout hoàn tất!

### Bước 1 — Lưu trạng thái lịch sử rollout hiện tại

```powershell
$kc = ".kube\floci-gke.yaml"
kubectl --kubeconfig $kc rollout history deployment/search-service -n ota
kubectl --kubeconfig $kc get pods -n ota -l app=search-service
```

### Bước 2 — Phá: Patch `readinessProbe` của `search-service` sang đường dẫn không tồn tại

```powershell
$patchJson = '[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/readyz-broken"}]'
kubectl --kubeconfig $kc patch deployment search-service -n ota --type=json -p $patchJson

# Theo dõi rollout bị kẹt do probe fail (sẽ timeout sau 45s như kỳ vọng!)
kubectl --kubeconfig $kc rollout status deployment/search-service -n ota --timeout=45s
Write-Host "Exit code (kỳ vọng != 0): $LASTEXITCODE" -ForegroundColor Yellow
```

### Bước 3 — Điều tra như kỹ sư SRE

```powershell
# Sẽ thấy 2 pods: 1 pod cũ '1/1 Running' vẫn sống, 1 pod mới '0/1 Running' bị chặn!
kubectl --kubeconfig $kc get pods -n ota -l app=search-service

# Xem event 'Readiness probe failed: HTTP probe failed with statuscode: 404'
$newPod = (kubectl --kubeconfig $kc get pods -n ota -l app=search-service --sort-by=.metadata.creationTimestamp -o jsonpath="{.items[-1].metadata.name}")
kubectl --kubeconfig $kc describe pod $newPod -n ota | Select-String -Context 1,5 "Events:|Readiness"
```

**Kết quả kỳ vọng:**
- Pod cũ vẫn `1/1 Running` và **không bị giết** -> người dùng không gặp downtime!
- Pod mới hiện `0/1 Running`, event báo `HTTP probe failed with statuscode: 404`.

### Bước 4 — Sửa: Rollback tức thì bằng `kubectl rollout undo`

```powershell
kubectl --kubeconfig $kc rollout undo deployment/search-service -n ota
kubectl --kubeconfig $kc rollout status deployment/search-service -n ota --timeout=90s

# Xác nhận chỉ còn lại pod khỏe mạnh 1/1 Running và đường dẫn probe đã quay về /readyz
kubectl --kubeconfig $kc get pods -n ota -l app=search-service
kubectl --kubeconfig $kc get deployment search-service -n ota -o jsonpath="{.spec.template.spec.containers[0].readinessProbe.httpGet.path}`n"
```

**Kết quả kỳ vọng:** `deployment "search-service" successfully rolled out`, còn `1/1 Running`, probe path là `/readyz`.
