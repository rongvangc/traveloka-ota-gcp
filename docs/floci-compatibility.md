# `floci-gcp` 0.16.0 Live Compatibility Report

Verified live on **2026-12-30** against `floci/floci-gcp:latest` (`0.16.0`, Quarkus `4.0.1` native, image revision `ab2a2a8722fb3461c57eeb08271634261e5e049d`) running on **Kiri** (`docker context = kiri`, Docker Engine `27.5.1` / CLI `29.9.2`, Compose `v5.8.0`) on **Windows 11 / Windows PowerShell 5.1**.

- **Container:** `ota-floci-gcp` (`http://localhost:4588`, project `floci-local`, persistent storage at `/app/data`)
- **Docker Socket:** `/var/run/docker.sock:/var/run/docker.sock` (container runs as `uid=0(root)`, socket `srw-rw---- 1 root root` is accessible)
- **Embedded DNS (inside `docker_default`):** `172.22.0.2:53`, resolving `[localhost.floci.io, floci-gcp] -> 172.22.0.2`
- **IAM Authorization Mode:** `DISABLED` by default (dummy Bearer token `floci` accepted everywhere)
- **Health Endpoint:** `GET http://localhost:4588/_floci/health` -> `status: "UP"`, `version: "0.16.0"`, all 28 services `running`
- **Re-runnable Probe:** `.\scripts\verify-floci-capabilities.ps1` (exit `0`)

> **Hard GKE Gate: PASSED.** Creating a GKE cluster via `floci-gcp` spawns a real `rancher/k3s:v1.37.2-k3s1` container attached to `docker_default`, exposes port `0.0.0.0:6550->6443/tcp`, returns a valid CA cert, serves Kubernetes HTTPS API directly to Windows, and cleans up both container and Docker volume on `DELETE`.

---

## Summary Matrix (All 10 GCP Services)

| # | Service | Status | Verified Protocol / Endpoint | Key Quirks & Notes |
|---|---|---|---|---|
| 1 | **GCS** | `PASS` | REST `http://localhost:4588/storage/v1/...` & `/upload/storage/v1/...` | Bucket create, media upload, `alt=media` read, delete all pass. `DELETE` on non-empty bucket returns failure (`bucket not empty`), matching real GCP. |
| 2 | **Pub/Sub (+ DLQ)** | `PASS` | REST `http://localhost:4588/v1/projects/{p}/...` & gRPC `:4588` | Topic, DLQ topic, subscription with `deadLetterPolicy` (echoed back), publish, pull, ack (`HTTP 200`), delete all pass. Use `PUBSUB_EMULATOR_HOST=localhost:4588` for `@google-cloud/pubsub`. |
| 3 | **Firestore** | `PASS` *(Quirk)* | **gRPC (HTTP/2) only** on `localhost:4588` (`/google.firestore.v1.Firestore/...`) | All REST paths (`/v1/projects/{p}/databases/(default)/documents/...`, `%28default%29`, `/firestore/v1/...`, `/databases`) return **HTTP 404** (`Resource not found`). Native gRPC HTTP/2 works (`status=200`, `content-type=application/grpc`, `grpc-status=5 Document not found`). Use `FIRESTORE_EMULATOR_HOST=localhost:4588` with `@google-cloud/firestore`. |
| 4 | **Secret Manager** | `PASS` *(Quirk)* | REST `http://localhost:4588/v1/projects/{p}/secrets...` | `createSecret`, `addVersion`, `versions/latest:access`, `deleteSecret` all pass. **Response omits `payload.dataCrc32c`** (`present=False`), so disable/skip strict CRC32C checks if a client enforces checksum presence. |
| 5 | **Cloud KMS** | `PASS` | REST `http://localhost:4588/v1/projects/{p}/locations/{l}/keyRings...` | `createKeyRing`, symmetric `ENCRYPT_DECRYPT` (`:encrypt`/`:decrypt`), `ASYMMETRIC_SIGN` (`RSA_SIGN_PKCS1_2048_SHA256`, `cryptoKeyVersions/1:asymmetricSign`), and `MAC` (`HMAC_SHA256`, `cryptoKeyVersions/1:macSign`) all pass. |
| 6 | **IAM + SignBlob** | `PASS` | REST `http://localhost:4588/v1/projects/{p}/serviceAccounts` & `POST /v1/projects/-/serviceAccounts/{email}:signBlob` | `createSA`, `signBlob` (returns `signedBlob` + `keyId`), and `deleteSA` all pass. |
| 7 | **Cloud Tasks** | `STUB` | REST `http://localhost:4588/v2/projects/{p}/locations/{l}/queues...` | Control-plane CRUD (`createQueue`, `createTask`, `listTasks`, `deleteQueue`) works, and `POST /v2/{taskName}:run` returns `HTTP 200` (`CloudTasksService.runTask`), **but no HTTP callback is dispatched**: delayed `scheduleTime` did NOT fire after 15s (`remaining tasks=1`) and manual `:run` did NOT hit the echo listener (`hit=False`). No background task dispatcher starts in `floci-gcp` 0.16.0 logs. |
| 8 | **Cloud Scheduler** | `PASS` | REST `http://localhost:4588/v1/projects/{p}/locations/{l}/jobs...` | `ScheduleDispatcher` runs automatically (tick every 10s). Both manual `:run` (`HTTP 200`, `hit=True`) **and** automatic `* * * * *` cron execution (`autoCron=FIRED`) dispatched real HTTP POST requests via `ScheduleInvoker` to the `docker_default` container target. |
| 9 | **Cloud Logging + Sink** | `PASS` | REST `http://localhost:4588/v2/entries:write`, `:list`, `/v2/projects/{p}/sinks` | Structured log write/list passes (`entries=1`). Log sink (`writerIdentity=serviceAccount:cloud-logs@system.gserviceaccount.com`) **actively exports JSON objects into GCS** in real GCP path layout (`{logName}/YYYY/MM/DD/HH:00:00_HH:59:59_S<id>.json`). |
| 10 | **GKE (Hard Gate)** | `PASS` *(Windows Host Quirk)* | Host mode `http://container.localhost:4588/v1/...` **or** Path mode `http://localhost:4588/container/v1/...` | Spawns real `rancher/k3s:v1.37.2-k3s1` on `docker_default` (`0.0.0.0:6550->6443/tcp`), extracts CA cert, reports `RUNNING` in ~3–6s (after initial ~9s image pull), responds over HTTPS (`401 Unauthorized` unauthenticated JSON `Status` as expected), and removes container + Docker volume on `DELETE`. |

---

## Verified Windows 11 / PowerShell 5.1 & Client Quirks

### 1. `container.localhost` DNS Resolution on Windows
- **`curl.exe`** resolves `container.localhost` via RFC 6761 (`GET http://container.localhost:4588/v1/...` -> `HTTP 200`).
- **Windows PowerShell 5.1** (`Invoke-RestMethod` / `Invoke-WebRequest` / `[System.Net.Dns]`) **FAILS**: `The remote name could not be resolved: 'container.localhost'`.
- **`gcloud` CLI** (Python `urllib3`/`getaddrinfo`) **FAILS** with `CLOUDSDK_API_ENDPOINT_OVERRIDES_CONTAINER=http://container.localhost:4588/`: `Errno 11001 getaddrinfo failed`.
- **Verified fix:** Use **path mode** `http://localhost:4588/container/` (verified live: `gcloud container clusters list --region=us-central1` exits `0`). `scripts/env.ps1` sets `CLOUDSDK_API_ENDPOINT_OVERRIDES_CONTAINER = "http://localhost:4588/container/"`.
- For Terraform (`hashicorp/google`), test `container_custom_endpoint = "http://localhost:4588/container/v1/"` (or `"http://container.localhost:4588/v1/"` if Go's resolver resolves `*.localhost` on Windows) in Task 8.

### 2. GKE TLS Verification via Windows `curl.exe` (`schannel`)
- `curl.exe --cacert <cluster-ca>` returns `curl: (60) schannel: the revocation status is unknown` because Windows `schannel` attempts CRL checks on the self-signed k3s CA cert.
- Passing `--ssl-no-revoke` validates the extracted `masterAuth.clusterCaCertificate` cleanly (`exit=0`, `HTTP 401` Kubernetes JSON `Status`). Go-based `kubectl` verifies k3s CA certificates natively without revocation checks.

### 3. GKE Backing Cluster Details (Live Probe Run)
- **Cluster Name:** `floci-gate-ff0fe039`
- **Backing Container:** `floci-gcp-gke-floci-local-floci-gate-ff0fe039`
- **Backing Image:** `rancher/k3s:v1.37.2-k3s1` (now cached locally in Kiri after first pull; startup ~6s)
- **Reported GKE Version:** `1.30.5-gke.1014001`
- **API Endpoint:** `localhost:6550` (`0.0.0.0:6550->6443/tcp, [::]:6550->6443/tcp`)
- **CA Cert Size:** `756`–`760` base64 chars
- **Docker Volume Created & Removed on Delete:** `floci-gcp-gke-floci-local-floci-gate-ff0fe039`
- **Note for In-Cluster Pods:** `floci-gcp` runs on `docker_default` (`172.22.0.2`) and attaches spawned `k3s` containers to the same network, so pods/containers should target `http://floci-gcp:4588` (or `FLOCI_GCP_BASE_URL`), while Windows host tooling targets `http://localhost:4588`.

### 4. Local Tooling Observed on Host
- **Node.js:** Not on default shell `PATH` in fresh shells; installed via `nvm` under `$env:NVM_HOME\v24.22.1\node.exe` (`v24.14.1`, `v24.22.1`, `v25.9.0` present).
- **`gcloud`:** `C:\Users\Sinh_\AppData\Local\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.ps1`
- **`terraform` / `kubectl`:** Not yet installed on `PATH` (to be installed/configured before Tasks 8–9).
- **Windows `curl.exe`:** Does not support `--http2-prior-knowledge`; Node 24 built-in `http2` works cleanly for direct HTTP/2 gRPC probing.

---

## Implications for Downstream Tasks

- **Task 2 (`services/shared`):**
  - **Firestore:** Use `@google-cloud/firestore` with `FIRESTORE_EMULATOR_HOST=localhost:4588` (or `floci-gcp:4588` in containers) — **do not** build a REST adapter because Firestore REST returns `404`.
  - **Pub/Sub:** Use `PUBSUB_EMULATOR_HOST=localhost:4588` (`floci-gcp:4588` in containers).
  - **Secret Manager:** Do not fail if `payload.dataCrc32c` is missing.
  - **Cloud KMS & IAM SignBlob:** Real REST/gRPC APIs work natively for encrypt/decrypt, `asymmetricSign`, `macSign`, and `signBlob`.
  - **Cloud Logging:** Real API writes entries and auto-exports matching entries to GCS via Log Sink (`writerIdentity=serviceAccount:cloud-logs@system.gserviceaccount.com`).
- **Task 5 (`booking-service`):**
  - **Cloud Tasks (`STUB`):** Still call the real Cloud Tasks API (`createQueue`, `createTask` with `scheduleTime`) so Terraform/SDK parity is preserved, **and** pair it with a transparent, documented in-process timer fallback (plus `POST /internal/bookings/:id/expire` and `POST /internal/reconcile` triggered by real **Cloud Scheduler**, which *does* fire automatic crons!).
  - **Cloud Scheduler (`PASS`):** Use a reachable container DNS target (`http://booking-service:3002/internal/reconcile` on `docker_default`, or cluster service/port-forward target when running on GKE) — both automatic cron firing and `:run` work!
- **Task 8 & 9 (Terraform + GKE + Kustomize):**
  - GKE (`google_container_cluster`) is backed by real `rancher/k3s:v1.37.2-k3s1` on Kiri. Use path mode `http://localhost:4588/container/` for `gcloud` on Windows.

---

## Latest Probe Output (`.\scripts\verify-floci-capabilities.ps1`)

```text
[PASS] Health: status=UP, version=0.16.0, gke=running
[PASS] GCS: bucket create + media upload + alt=media read OK
[PASS] Pub/Sub: topics+DLQ sub (dlqEchoed=True)+publish+pull+ack(HTTP 200) OK
[PASS] Firestore: REST HTTP 404 (expected on floci-gcp 0.16.0: gRPC-only); gRPC HTTP/2 GetDocument OK (status=200 ct=application/grpc grpc-status=5 grpc-message=Document%20not%20found%3A%20); use FIRESTORE_EMULATOR_HOST=localhost:4588
[PASS] Secret Manager: create+addVersion+access OK; dataCrc32c present=False (val=)
[PASS] Cloud KMS: encrypt/decrypt OK; asymmetricSign(v1) OK; macSign(v1) OK
[PASS] IAM + SignBlob: createSA OK (ota-probe-ff0fe039@floci-local.iam.gserviceaccount.com); signBlob OK (keyId=dea0bb9b52794d176c5b3c63da38c641ceff547d)
[STUB] Cloud Tasks: echo-listener=UP; createQueue+createTask OK (.../tasks/541168ea-3aed-497c-9368-9d158accfa42); delayed HTTP dispatch=NOT_FIRED after 15s (remaining tasks=1); manual :run HTTP 200 hit=False
[PASS] Cloud Scheduler: echo-listener=UP; createJob OK; manualRun HTTP 200 hit=True; autoCron=FIRED
[PASS] Cloud Logging + Sink: createSink OK (writerIdentity=serviceAccount:cloud-logs@system.gserviceaccount.com); write+list OK (entries=1); sinkExportToGCS=YES (1 obj)
[PASS] GKE (HARD GATE): hostMode=HTTP 200, pathMode=HTTP 200; createCluster op=operation-8ebf064f-c14a-4000-bff0-12024bd1bd09 status=RUNNING; finalStatus=RUNNING; backingContainers=floci-gcp-gke-floci-local-floci-gate-ff0fe039|rancher/k3s:v1.37.2-k3s1|Up 6 seconds|0.0.0.0:6550->6443/tcp, [::]:6550->6443/tcp; endpoint=localhost:6550, version=1.30.5-gke.1014001, caLen=756; k8sProbe(https://localhost:6550/version) exit=0 out={"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"Unauthorized","reason":"Unauthorized","code":401} 401; k8sCaProbe(--ssl-no-revoke) exit=0; deleteCluster HTTP 200
```
