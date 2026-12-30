# Traveloka-Style OTA Microservices on GCP (`floci-gcp`), Terraform, GKE & Kustomize Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a complete, standalone, $0-cost Traveloka-style OTA microservices platform (`search-service`, `booking-service`, `fulfillment-service`, `mock-suppliers`) on `floci-gcp` with full Terraform IaC (including GKE), Kustomize deployment manifests, GitHub Actions CI/CD to public GHCR, OpenTelemetry/Prometheus/Grafana/Jaeger observability, and progressive Vietnamese learning guides.

**Architecture:** One unified TypeScript/Node.js 24 npm-workspace repository at `C:\Users\Sinh_\Projects\traveloka-ota-gcp` (outside OneDrive). Terraform provisions all 10 emulated GCP services including `google_container_cluster` (GKE) against `floci-gcp` (`:4588`); Kustomize (`kubectl apply -k`, no Helm) manages the 4 microservice workloads and observability stack inside that GKE cluster; GitHub Actions validates tests, Terraform, and Kustomize against a `floci-gcp` service container and publishes public multi-stage images to `ghcr.io/rongvangc/ota-*`.

**Tech Stack:** TypeScript 5, Node.js 24 (via `nvm`), Fastify 5, Zod 3, Pino 9, Vitest 3, OpenTelemetry SDK + Prometheus client, Official `@google-cloud/*` SDKs, Docker (Kiri) + Compose v5, `floci/floci-gcp:latest`, Terraform (`hashicorp/google` ~> 6.0), `kubectl` + Kustomize, GitHub Actions, GHCR, Prometheus, Grafana, Jaeger.

**Spec:** [2026-12-30-traveloka-ota-gcp-design.md](file:///C:/Users/Sinh_/Projects/traveloka-ota-gcp/docs/superpowers/specs/2026-12-30-traveloka-ota-gcp-design.md)

## Global Constraints

- **Project Root:** `C:\Users\Sinh_\Projects\traveloka-ota-gcp` (single standalone folder, outside OneDrive; never touch `C:\Users\Sinh_\OneDrive\Desktop\App\Learn\devops-floci-lab`).
- **Host Environment:** Windows 11, Windows PowerShell 5.1 (all `.ps1` scripts and CLI commands must work in PowerShell 5.1 without POSIX-only syntax); Docker via Kiri (`docker context` = `kiri`).
- **Cost & Auth:** 100% $0 local + CI execution via `floci/floci-gcp:latest` (`project = "floci-local"`, single port `4588`). Zero real GCP billing or login.
- **Public GitHub & GHCR:** Repo `github.com/rongvangc/traveloka-ota-gcp` and packages `ghcr.io/rongvangc/ota-*` are public (no `imagePullSecrets` needed in K8s).
- **No Helm, No Frontend UI, No Hardcoded Secrets:** Kustomize only (`kubectl apply -k`); backend APIs + scripts only; supplier API keys must come from Secret Manager.
- **Hard GKE Gate:** GKE (`google_container_cluster` on `floci-gcp` with `/var/run/docker.sock` mounted) MUST be verified live in Task 1. If a Kiri/`floci-gcp` incompatibility blocks real pods on emulated GKE, STOP and escalate immediately — never silently fall back to standalone `kiri k8s`/Minikube.
- **Non-GKE Emulator Gap Policy:** For non-GKE background features (Cloud Tasks timed dispatch, Cloud Scheduler cron firing, Logging Sink GCS export, KMS signing), always keep real GCP API/Terraform calls where supported and add transparent, documented in-app fallback triggers only where `floci-gcp` stubs execution.
- **Service Standards:** Every HTTP service exposes `/healthz`, `/readyz`, `/metrics`, JSON Pino logs, OTel tracing, and graceful shutdown on `SIGTERM`/`SIGINT`; every Dockerfile is multi-stage, non-root, and slim Node 24.
- **Documentation Language:** All user-facing docs (`README.md`, `docs/guides/01..05.md`) are written in **Vietnamese**.

## Review Focus

1. **Booking Idempotency & Missing Key:** Re-sending `POST /api/v1/bookings` with the same `Idempotency-Key` returns the existing booking without duplicate supplier holds or Firestore writes; omitting `Idempotency-Key` returns `400`. *(Pinned in Task 5)*
2. **Invalid State Transitions on Payment:** Calling `POST /api/v1/bookings/:id/pay` on an `EXPIRED` or `FAILED_COMPENSATED` booking returns `409 Conflict` without calling supplier `/confirm` or publishing Pub/Sub; calling `/pay` twice on an already-`CONFIRMED` booking is idempotent without duplicate events. *(Pinned in Task 5)*
3. **Malformed Search Dates & Expired Offer Rejection:** `GET /api/v1/search` with `checkOut <= checkIn` returns `400`; `POST /api/v1/bookings` with an unknown or expired `offerId` fails fast with `404`/`410` before calling KMS or suppliers. *(Pinned in Tasks 4 & 5)*
4. **Supplier Auth Failure & Compensation Failure:** Supplier `401` (rotated key) triggers Secret Manager cache refresh or degrades cleanly; if `/hotels/cancel` fails during Saga rollback after a flight hold failure, booking transitions to `COMPENSATION_FAILED` (not falsely `FAILED_COMPENSATED`). *(Pinned in Tasks 4 & 5)*
5. **At-Least-Once Pub/Sub Redelivery & Poison JSON in Fulfillment:** Redelivering `booking.confirmed` for an already-`FULFILLED` booking acks cleanly without overwriting the voucher; corrupt non-JSON Pub/Sub payloads nack cleanly toward `booking-events-dlq` without crashing the worker. *(Pinned in Task 6)*

---

## File Structure Map

- `C:\Users\Sinh_\Projects\traveloka-ota-gcp\`
  - `.gitignore`, `README.md` (Vietnamese master overview)
  - `docker/compose.yaml` (starts `floci-gcp` in Task 1; expanded to all 4 services in Task 7)
  - `scripts/env.ps1`, `scripts/verify-floci-capabilities.ps1`, `scripts/e2e-smoke.ps1`
  - `docs/floci-compatibility.md` (live probe report from Task 1)
  - `docs/guides/01-microservices-and-docker.md` … `05-observability-on-gke.md`
  - `services/` (npm workspaces: `shared`, `mock-suppliers`, `search-service`, `booking-service`, `fulfillment-service`)
  - `infra/terraform/modules/{gke,storage,pubsub,firestore,secrets,kms,iam,tasks-scheduler,logging}/` + `infra/terraform/envs/floci-local/`
  - `k8s/base/`, `k8s/overlays/{floci-gke,ci}/`, `k8s/observability/`
  - `.github/workflows/ci.yml`

---

### Task 1: Project Initialization, `floci-gcp` Live Capability Gate & Git Bootstrap

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\.gitignore`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docker\compose.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\scripts\env.ps1`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\scripts\verify-floci-capabilities.ps1`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docs\floci-compatibility.md`

**Interfaces:**
- Produces:
  - Running `floci-gcp` container on `localhost:4588` (with `/var/run/docker.sock` mounted for GKE emulation).
  - `scripts/env.ps1` exporting `CLOUDSDK_CORE_PROJECT=floci-local`, `CLOUDSDK_AUTH_ACCESS_TOKEN=floci`, and `CLOUDSDK_API_ENDPOINT_OVERRIDES_*` (storage, pubsub, secretmanager, iam, cloudkms, container, cloudtasks, cloudscheduler, logging).
  - `docs/floci-compatibility.md` documenting exact verified endpoints/quirks for all 10 GCP services and confirming whether GKE (`container.localhost:4588`) passes the hard gate.

- [ ] **Step 1: Initialize Git repo and `.gitignore`**

Run `git init -b main` in `C:\Users\Sinh_\Projects\traveloka-ota-gcp`. Create `.gitignore` ignoring `node_modules/`, `dist/`, `.terraform/`, `*.tfstate*`, `.env`, `coverage/`, `*.log`, and `.kube/`.

- [ ] **Step 2: Create initial `docker/compose.yaml` and `scripts/env.ps1`**

In `docker/compose.yaml`, define service `floci-gcp` (`floci/floci-gcp:latest`, container `ota-floci-gcp`, port `4588:4588`, persistent volume `floci-gcp-data:/app/data`, `/var/run/docker.sock:/var/run/docker.sock`, `FLOCI_GCP_DEFAULT_PROJECT_ID=floci-local`, `FLOCI_GCP_HOSTNAME=floci-gcp`, `FLOCI_GCP_BASE_URL=http://floci-gcp:4588`).
In `scripts/env.ps1`, configure PowerShell session overrides for `gcloud` targeting `http://localhost:4588/` (and `http://container.localhost:4588/` for `CLOUDSDK_API_ENDPOINT_OVERRIDES_CONTAINER`).

- [ ] **Step 3: Write `scripts/verify-floci-capabilities.ps1`**

PowerShell script that checks `GET http://localhost:4588/_floci/health` and probes all 10 services against live `floci-gcp`: GCS bucket create/upload, Pub/Sub topic+sub+DLQ, Firestore REST/gRPC health, Secret Manager create/access, KMS keyring+symmetric key+encrypt/decrypt+signing key, IAM service account+SignBlob, Cloud Tasks queue+task create, Cloud Scheduler job create, Cloud Logging write+sink create, and **GKE cluster create/describe/delete via `http://container.localhost:4588/v1/...`** (verifying `k3s` container spawn and kubeconfig reachability from Windows). Prints a structured PASS/STUB/FAIL table and exits non-zero if GKE fails.

- [ ] **Step 4: Run live capability verification (HARD GATE)**

Run:
```powershell
cd C:\Users\Sinh_\Projects\traveloka-ota-gcp
docker compose -f docker\compose.yaml up -d floci-gcp
.\scripts\verify-floci-capabilities.ps1
```
Expected: `floci-gcp` reports `UP`, all 10 services probed, and GKE passes. **If GKE fails on Kiri + `/var/run/docker.sock`, STOP immediately and escalate findings to the user before continuing.**

- [ ] **Step 5: Record probe findings in `docs/floci-compatibility.md` and commit**

Write exact verified endpoint paths, SDK quirks, and any stub-only non-GKE executors into `docs/floci-compatibility.md`. Commit `.gitignore`, `docker/compose.yaml`, `scripts/env.ps1`, `scripts/verify-floci-capabilities.ps1`, `docs/floci-compatibility.md` with `chore: bootstrap traveloka-ota-gcp repo and verify floci-gcp capabilities`.

---

### Task 2: Shared TypeScript Workspace & GCP/Floci SDK Layer (`services/shared`)

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\package.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\tsconfig.base.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\vitest.config.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\package.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\tsconfig.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\types.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\telemetry.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\server.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\config.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\secrets.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\kms.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\storage.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\firestore.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\pubsub.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\tasks.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\gcp\logging.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\src\index.ts`
- Test: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\test\secrets-cache.test.ts`
- Test: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\shared\test\gcp.integration.test.ts`

**Interfaces:**
- Consumes: Verified endpoint paths & emulator flags from `docs/floci-compatibility.md` (Task 1).
- Produces (exported from `@ota/shared`):
  - Types: `BookingType = 'hotel' | 'flight' | 'combo'`, `BookingStatus = 'PENDING_PAYMENT' | 'CONFIRMED' | 'FULFILLED' | 'EXPIRED' | 'FAILED_COMPENSATED' | 'COMPENSATION_FAILED'`, `OfferSnapshot`, `BookingRecord`, `BookingEvent`, `VoucherMetadata`, `SupplierFaultConfig`.
  - `initTelemetry(serviceName: string): { registry: Registry; shutdown: () => Promise<void> }`
  - `createServiceApp(opts: { serviceName: string; readinessCheck: () => Promise<boolean> }): FastifyInstance` (registers `/healthz`, `/readyz`, `/metrics`, Pino JSON logger, graceful `SIGTERM`/`SIGINT` hook).
  - `SecretCacheClient`: `getSecret(name: string): Promise<string>`, `invalidate(name: string): void`.
  - `GcpClients` (via `createGcpClients(env?)`): `secrets: SecretCacheClient`, `firestore`, `kms` (`encryptPii`, `decryptPii`, `signDigest`), `storage` (`uploadVoucher`, `createSignedUrl`), `pubsub` (`publishBookingEvent`, `subscribeBookingEvents`), `tasks` (`enqueueBookingExpiry`), `auditLog` (`writeBookingAudit`).

- [ ] **Step 1: Verify Node.js 24 is active and scaffold npm workspace**

Ensure `node -v` prints `v24.x` (via `nvm use 24.22.1` or full nvm path). Create `services/package.json` with workspaces `["shared", "mock-suppliers", "search-service", "booking-service", "fulfillment-service"]` and root scripts (`typecheck`, `test:unit` excluding `*.integration.test.ts`, `test:integration` running only `*.integration.test.ts`, `build`), `tsconfig.base.json`, and `vitest.config.ts`. Install workspace dependencies (`fastify`, `zod`, `pino`, `prom-client`, `@opentelemetry/*`, `@google-cloud/*`, `typescript`, `vitest`, `tsx`).

- [ ] **Step 2: Write failing unit test for `SecretCacheClient` TTL & invalidation**

In `services/shared/test/secrets-cache.test.ts`:
- `caches fetched secret within TTL without re-calling provider` (asserts provider called once for two reads)
- `re-fetches secret after invalidate(name) or TTL expiry` (asserts rotated key value returned after invalidation — supports Review Focus #4)

- [ ] **Step 3: Run unit test to verify it fails**

Run: `npm --prefix services run test:unit -- shared/test/secrets-cache.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 4: Implement `@ota/shared` types, telemetry, Fastify factory, and GCP/floci adapters**

Implement all modules in `services/shared/src/` using the exact endpoint conventions proven in `docs/floci-compatibility.md`. Encapsulate emulator-host routing (`FLOCI_ENDPOINT`, `GOOGLE_CLOUD_PROJECT`, insecure credentials / REST fallbacks) cleanly inside `src/gcp/config.ts` so services never hardcode emulator hacks.

- [ ] **Step 5: Write and run `floci-gcp` integration smoke test for `@ota/shared`**

In `services/shared/test/gcp.integration.test.ts`: test Secret Manager round-trip, Firestore write/read, KMS encrypt/decrypt + sign, GCS upload + signed URL, Pub/Sub publish/pull, Cloud Tasks enqueue, and Cloud Logging write against live `localhost:4588`.
Run: `npm --prefix services run typecheck`, `npm --prefix services run test:unit`, and `npm --prefix services run test:integration`
Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add services/
git commit -m "feat(shared): add TypeScript workspace, OTel/Fastify base, and floci-gcp SDK adapters"
```

---

### Task 3: `mock-suppliers` Service (Hotel & Flight Simulator + Fault Injection)

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\mock-suppliers\package.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\mock-suppliers\tsconfig.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\mock-suppliers\src\inventory.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\mock-suppliers\src\app.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\mock-suppliers\src\index.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\mock-suppliers\Dockerfile`
- Test: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\mock-suppliers\test\suppliers.test.ts`

**Interfaces:**
- Consumes: `createServiceApp`, `initTelemetry`, `SupplierFaultConfig` from `@ota/shared`.
- Produces (HTTP on port `4000`):
  - `GET /hotels/search?destination=&checkIn=&checkOut=` (requires `X-Supplier-Key` matching `HOTEL_SUPPLIER_KEY`)
  - `POST /hotels/hold`, `POST /hotels/confirm`, `POST /hotels/cancel` (returns `{ holdId, status, supplierRef }`)
  - `GET /flights/search?destination=&checkIn=&checkOut=` (requires `X-Supplier-Key` matching `FLIGHT_SUPPLIER_KEY`)
  - `POST /flights/hold`, `POST /flights/confirm`, `POST /flights/cancel`
  - `POST /admin/faults` & `GET /admin/faults`: `{ hotel?: { latencyMs?, errorRate?, forceHoldFail? }, flight?: { latencyMs?, errorRate?, forceHoldFail? } }`
  - `GET /healthz`, `GET /readyz`, `GET /metrics`

- [ ] **Step 1: Write failing tests in `services/mock-suppliers/test/suppliers.test.ts`**

Test cases:
- `rejects search with missing or wrong X-Supplier-Key (401)`
- `returns hotel and flight search results for valid destination and keys (200)`
- `supports hold -> confirm and hold -> cancel lifecycles`
- `enforces fault injection via POST /admin/faults (forceHoldFail returns 503; latencyMs delays response)`

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix services test -- mock-suppliers/test/suppliers.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `mock-suppliers` (`inventory.ts`, `app.ts`, `index.ts`) and multi-stage `Dockerfile`**

Build deterministic fixture inventory (hotels & flights for `DAD`, `SGN`, `HAN`, `BKK`, `SIN`), in-memory hold store, per-supplier key check, fault-injection middleware, and multi-stage non-root Node 24 `Dockerfile` (`USER node`, `HEALTHCHECK` against `/healthz`).

- [ ] **Step 4: Run tests and verify Docker image builds**

Run:
```powershell
npm --prefix services test -- mock-suppliers/test/suppliers.test.ts
docker build -f services\mock-suppliers\Dockerfile -t ota-mock-suppliers:dev services
```
Expected: Tests PASS and Docker build succeeds as non-root.

- [ ] **Step 5: Commit**

```powershell
git add services/mock-suppliers
git commit -m "feat(mock-suppliers): add hotel/flight supplier simulator with fault injection and Dockerfile"
```

---

### Task 4: `search-service` (Multi-Supplier Aggregator, Circuit Breaker & Firestore Offer Cache)

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\package.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\tsconfig.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\src\circuit-breaker.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\src\supplier-client.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\src\app.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\src\index.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\Dockerfile`
- Test: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\test\circuit-breaker.test.ts`
- Test: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\search-service\test\search.test.ts`

**Interfaces:**
- Consumes: `@ota/shared` (`createServiceApp`, `GcpClients`, `OfferSnapshot`), `mock-suppliers` HTTP API (`SUPPLIER_BASE_URL`).
- Produces (HTTP on port `3001`):
  - `GET /api/v1/search?destination=&checkIn=&checkOut=&type=hotel|flight|combo` → `{ offers: OfferSnapshot[], degradedSuppliers: string[] }`
  - Persists each `OfferSnapshot` (`offerId`, `type`, `destination`, `checkIn`, `checkOut`, `hotel?`, `flight?`, `totalPriceVnd`, `expiresAt`) in Firestore collection `offers`.
  - Exports Prometheus metrics: `ota_supplier_requests_total`, `ota_supplier_request_duration_seconds`, `ota_circuit_breaker_state`.

- [ ] **Step 1: Write failing tests for circuit breaker and search endpoint (including Review Focus #3 & #4)**

In `circuit-breaker.test.ts`:
- `opens circuit after threshold consecutive failures and short-circuits subsequent calls`
- `transitions to half-open after cooldown and closes on successful probe`

In `search.test.ts`:
- `returns 400 when checkOut <= checkIn or invalid type` *(Review Focus #3)*
- `fans out to hotel + flight suppliers in parallel for combo and stores OfferSnapshot in Firestore`
- `returns partial results with degradedSuppliers=['flight'] when flight supplier returns 503`
- `invalidates Secret Manager cache and retries once when supplier returns 401 (rotated key)` *(Review Focus #4)*

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --prefix services test -- search-service/test/`
Expected: FAIL.

- [ ] **Step 3: Implement `circuit-breaker.ts`, `supplier-client.ts`, `app.ts`, `index.ts`, and multi-stage `Dockerfile`**

Implement per-supplier `CircuitBreaker`, `SupplierClient` (fetches `hotel-supplier-api-key` / `flight-supplier-api-key` from Secret Manager cache, retries once on 401 after `secrets.invalidate()`, enforces per-call timeout and Prometheus instrumentation), Fastify route `/api/v1/search` with Zod validation, Firestore `offers` persistence, and non-root multi-stage `Dockerfile`.

- [ ] **Step 4: Run tests and verify Docker image builds**

Run:
```powershell
npm --prefix services test -- search-service/test/
docker build -f services\search-service\Dockerfile -t ota-search-service:dev services
```
Expected: All tests PASS and Docker build succeeds.

- [ ] **Step 5: Commit**

```powershell
git add services/search-service
git commit -m "feat(search-service): add multi-supplier aggregator, circuit breaker, and offer cache"
```

---

### Task 5: `booking-service` (Idempotent Combo Booking, Mini-Saga, KMS PII, Cloud Tasks & Pub/Sub)

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\booking-service\package.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\booking-service\tsconfig.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\booking-service\src\saga.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\booking-service\src\app.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\booking-service\src\index.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\booking-service\Dockerfile`
- Test: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\booking-service\test\booking.test.ts`

**Interfaces:**
- Consumes: `@ota/shared` (`GcpClients`, `BookingRecord`, `BookingEvent`, `OfferSnapshot`), `mock-suppliers` HTTP API (`hold`/`confirm`/`cancel`), Firestore `offers` written by Task 4.
- Produces (HTTP on port `3002` + Pub/Sub events):
  - `POST /api/v1/bookings` (header `Idempotency-Key`, body `{ offerId, guest: { fullName, email, passportNumber }, simulateFailure?: boolean }`) → `201 { bookingId, status: 'PENDING_PAYMENT', expiresAt, supplierHolds }`
  - `POST /api/v1/bookings/:id/pay` → `200 { bookingId, status: 'CONFIRMED' }` + publishes `BookingEvent` (`eventType: 'booking.confirmed'`, W3C `traceparent`) to Pub/Sub `booking-events`
  - `POST /internal/bookings/:id/expire` → `200 { bookingId, status: 'EXPIRED' | currentStatus }` (idempotent; releases holds + publishes `booking.cancelled`)
  - `POST /internal/reconcile` → `200 { expiredCount: number }` (Cloud Scheduler target)
  - `GET /api/v1/bookings/:id` → returns `BookingRecord` with `passportNumber` masked (`***1234`), never plaintext ciphertext or raw PII
  - Prometheus metrics: `ota_bookings_total{status,type}`, `ota_saga_compensations_total{outcome}`.

- [ ] **Step 1: Write failing tests in `services/booking-service/test/booking.test.ts` (including Review Focus #1, #2, #3, #4)**

Test cases:
- `returns 400 when Idempotency-Key header is missing` *(Review Focus #1)*
- `returns existing booking without duplicate supplier holds when Idempotency-Key is repeated` *(Review Focus #1)*
- `returns 404 for unknown offerId and 410 for expired offerId before calling KMS or suppliers` *(Review Focus #3)*
- `creates PENDING_PAYMENT combo booking, encrypts passportNumber via KMS (no plaintext stored), and enqueues Cloud Tasks expiry`
- `compensates hotel hold when flight hold fails and marks booking FAILED_COMPENSATED`
- `marks booking COMPENSATION_FAILED when hotel cancel also fails during rollback` *(Review Focus #4)*
- `confirms holds and publishes booking.confirmed on /pay; repeat /pay is idempotent without duplicate Pub/Sub publish` *(Review Focus #2)*
- `returns 409 Conflict when calling /pay on EXPIRED or FAILED_COMPENSATED booking` *(Review Focus #2)*
- `expires PENDING_PAYMENT booking on /internal/bookings/:id/expire and sweeps overdue holds on /internal/reconcile`
- `masks passportNumber in GET /api/v1/bookings/:id response`

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --prefix services test -- booking-service/test/booking.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `saga.ts`, `app.ts`, `index.ts`, and multi-stage `Dockerfile`**

Implement Saga hold/compensate/confirm orchestrator, Firestore idempotency check, KMS PII encryption, Cloud Tasks expiry scheduling (plus transparent optional in-process fallback timer only if `docs/floci-compatibility.md` recorded Cloud Tasks dispatch as stub-only), Pub/Sub event publishing with trace propagation, and non-root multi-stage `Dockerfile`.

- [ ] **Step 4: Run tests and verify Docker image builds**

Run:
```powershell
npm --prefix services test -- booking-service/test/booking.test.ts
docker build -f services\booking-service\Dockerfile -t ota-booking-service:dev services
```
Expected: All tests PASS and Docker build succeeds.

- [ ] **Step 5: Commit**

```powershell
git add services/booking-service
git commit -m "feat(booking-service): add idempotent combo booking, mini-Saga, KMS PII, Cloud Tasks, and Pub/Sub"
```

---

### Task 6: `fulfillment-service` (Pub/Sub Consumer + DLQ, KMS Voucher Signing, GCS & Cloud Logging)

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\fulfillment-service\package.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\fulfillment-service\tsconfig.json`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\fulfillment-service\src\processor.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\fulfillment-service\src\index.ts`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\fulfillment-service\Dockerfile`
- Test: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\services\fulfillment-service\test\processor.test.ts`

**Interfaces:**
- Consumes: `@ota/shared` (`GcpClients`, `BookingEvent`, `BookingRecord`, `VoucherMetadata`), Pub/Sub subscription `booking-events-fulfillment` (with DLQ `booking-events-dlq`), Firestore `bookings` written by Task 5.
- Produces:
  - HTTP health/metrics server on port `3003` (`/healthz`, `/readyz`, `/metrics`).
  - GCS objects at `gs://ota-vouchers/vouchers/<bookingId>.json` and `gs://ota-vouchers/vouchers/<bookingId>.txt`.
  - Updates Firestore `bookings/<bookingId>` to `status: 'FULFILLED'` with `voucher: VoucherMetadata` (`objectPath`, `signature`, `signedUrl`, `issuedAt`).
  - Structured audit log entry via Cloud Logging (`ota-audit` log name → sink `ota-audit-logs` GCS bucket).
  - Prometheus metrics: `ota_fulfillment_messages_total{outcome}` (`fulfilled`, `duplicate_skipped`, `nacked_dlq`).

- [ ] **Step 1: Write failing tests in `services/fulfillment-service/test/processor.test.ts` (including Review Focus #5)**

Test cases:
- `processes booking.confirmed: signs voucher with KMS, uploads to GCS, generates signed URL, updates Firestore to FULFILLED, writes Cloud Logging audit, and acks`
- `handles redelivered booking.confirmed for already-FULFILLED booking idempotently without overwriting GCS or double-logging` *(Review Focus #5)*
- `nacks message when simulateFailure is true so Pub/Sub redelivers toward DLQ`
- `nacks corrupt non-JSON Pub/Sub payload cleanly without throwing unhandled exception` *(Review Focus #5)*

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --prefix services test -- fulfillment-service/test/processor.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `processor.ts`, `index.ts`, and multi-stage `Dockerfile`**

Implement message handler extracting W3C `traceparent` from Pub/Sub attributes to continue distributed trace, voucher builder + KMS signer + GCS upload + IAM signed URL + Firestore update + Cloud Logging write, graceful shutdown closing Pub/Sub subscriber before HTTP server, and non-root multi-stage `Dockerfile`.

- [ ] **Step 4: Run tests and verify Docker image builds**

Run:
```powershell
npm --prefix services test -- fulfillment-service/test/processor.test.ts
docker build -f services\fulfillment-service\Dockerfile -t ota-fulfillment-service:dev services
```
Expected: All tests PASS and Docker build succeeds.

- [ ] **Step 5: Commit**

```powershell
git add services/fulfillment-service
git commit -m "feat(fulfillment-service): add Pub/Sub voucher worker with KMS signing, GCS upload, and DLQ handling"
```

---

### Task 7: Full Local Docker Compose Stack & End-to-End Smoke Suite

**Files:**
- Modify: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docker\compose.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\scripts\bootstrap-floci.ps1`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\scripts\e2e-smoke.ps1`

**Interfaces:**
- Consumes: Dockerfiles from Tasks 3–6, `scripts/env.ps1` from Task 1.
- Produces:
  - One-command local full stack (`docker compose -f docker\compose.yaml up -d --build`) running `floci-gcp` (`:4588`), `mock-suppliers` (`:4000`), `search-service` (`:3001`), `booking-service` (`:3002`), `fulfillment-service` (`:3003`).
  - `scripts/e2e-smoke.ps1` parameterized by `-SearchUrl`, `-BookingUrl`, `-SupplierUrl` so it works identically against Docker Compose (Task 7), CI (Task 10), and GKE Ingress (Task 9).

- [ ] **Step 1: Expand `docker/compose.yaml` and create `scripts/bootstrap-floci.ps1`**

Wire all 4 microservices onto shared internal Docker network `ota-net` with `depends_on: floci-gcp (service_healthy)`, healthchecks, and `FLOCI_ENDPOINT=http://floci-gcp:4588`. Create `scripts/bootstrap-floci.ps1` (lightweight bootstrap for running Compose before Terraform in Guide 01; idempotent so it never conflicts with Terraform in Task 8).

- [ ] **Step 2: Write `scripts/e2e-smoke.ps1` covering all 5 OTA scenarios**

Scenarios verified automatically with non-zero exit on any failure:
1. Happy-path combo search → idempotent booking → pay → wait for `FULFILLED` → download voucher from GCS & verify KMS signature.
2. Fault injection (`flight` 503) → combo search returns degraded hotel results (`degradedSuppliers: ["flight"]`).
3. Fault injection (`flight` `forceHoldFail: true`) → combo booking triggers hotel cancel compensation → status `FAILED_COMPENSATED`.
4. Unpaid hold expiry → booking transitions to `EXPIRED` and subsequent `/pay` returns `409`.
5. Poison-pill booking (`simulateFailure: true`) → `fulfillment-service` nacks → message lands in `booking-events-dlq`.

- [ ] **Step 3: Boot full Compose stack and run `scripts/e2e-smoke.ps1`**

Run:
```powershell
docker compose -f docker\compose.yaml up -d --build
.\scripts\bootstrap-floci.ps1
.\scripts\e2e-smoke.ps1
```
Expected: All 5 containers `(healthy)` and all 5 E2E scenarios report `PASS`.

- [ ] **Step 4: Commit**

```powershell
git add docker/compose.yaml scripts/bootstrap-floci.ps1 scripts/e2e-smoke.ps1
git commit -m "feat(docker): wire full 4-service Compose stack and end-to-end OTA smoke suite"
```

---

### Task 8: Modular Terraform IaC (`infra/terraform/`) for All 10 GCP Services + GKE

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\gke\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\storage\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\pubsub\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\firestore\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\secrets\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\kms\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\iam\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\tasks-scheduler\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\modules\logging\{main,variables,outputs}.tf`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\envs\floci-local\{providers,variables,main,outputs,terraform.tfvars}.tf`

**Interfaces:**
- Consumes: Verified custom endpoint URLs from `docs/floci-compatibility.md` (Task 1); native `terraform` CLI on Windows.
- Produces:
  - Toggleable `var.enable_gke` (default `true` locally, `false` in fast GitHub Actions CI where `docker.sock` GKE is skipped).
  - Provisioned resources matching every service config: GKE cluster `ota-gke-cluster`, GCS buckets `ota-vouchers` (versioned) & `ota-audit-logs`, Pub/Sub `booking-events` + `booking-events-fulfillment` (with DLQ `booking-events-dlq`) + `booking-events-audit`, Firestore database, Secret Manager `hotel-supplier-api-key` & `flight-supplier-api-key`, KMS keyring `ota-keyring` + PII symmetric key + voucher signing key, IAM SAs `search-sa`/`booking-sa`/`fulfillment-sa` + bindings, Cloud Tasks `booking-expiry-queue`, Cloud Scheduler `booking-reconcile-job`, Cloud Logging Sink → `ota-audit-logs`.
  - Outputs: `gke_cluster_name`, `gke_endpoint`, `gke_ca_certificate`, `voucher_bucket`, `audit_bucket`, `booking_topic`, `dlq_topic`, `kms_pii_key_id`, `kms_sign_key_id`, `service_accounts`.

- [ ] **Step 1: Verify or install native `terraform` CLI on Windows**

Check `terraform version`. If missing, install native Terraform (e.g., via `choco install terraform -y` with user confirmation if elevation needed, or official Zip to `C:\Users\Sinh_\bin` added to `PATH`) and confirm `terraform version` prints `>= 1.6`.

- [ ] **Step 2: Author all 9 Terraform modules and `envs/floci-local/`**

Use `hashicorp/google` (`~> 6.0`) configured with `access_token = var.access_token` and verified `*_custom_endpoint` values pointing to `http://localhost:4588` and `http://container.localhost:4588/v1/`.

- [ ] **Step 3: Validate and run full Terraform lifecycle (`init` → `fmt` → `validate` → `plan` → `apply` → `destroy` → `apply`)**

Reset `floci-gcp` to a clean state (`docker compose -f docker\compose.yaml down -v; docker compose -f docker\compose.yaml up -d floci-gcp`), then run:
```powershell
cd C:\Users\Sinh_\Projects\traveloka-ota-gcp\infra\terraform\envs\floci-local
terraform fmt -check -recursive ..\..
terraform init
terraform validate
terraform plan -out=tfplan
terraform apply -auto-approve tfplan
terraform output
```
Verify every created resource via `gcloud` (using `. ..\..\..\..\scripts\env.ps1`), then test `terraform destroy -auto-approve` and re-`apply` to confirm clean idempotency.

- [ ] **Step 4: Re-run `scripts/e2e-smoke.ps1` against Terraform-provisioned `floci-gcp` (without `bootstrap-floci.ps1`)**

Bring up the 4 app containers against the Terraform-provisioned `floci-gcp` and run `.\scripts\e2e-smoke.ps1`.
Expected: All 5 E2E scenarios PASS directly against Terraform-managed resources.

- [ ] **Step 5: Commit**

```powershell
git add infra/terraform
git commit -m "feat(infra): add modular Terraform for 10 GCP services and GKE on floci-gcp"
```

---

### Task 9: Kustomize Manifests on GKE (`k8s/base`, `k8s/overlays/*`) & Observability Stack (`k8s/observability`)

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\base\kustomization.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\base\namespace.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\base\configmap.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\base\{mock-suppliers,search-service,booking-service,fulfillment-service}.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\base\ingress.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\base\hpa.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\base\networkpolicy.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\overlays\floci-gke\kustomization.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\overlays\floci-gke\patch-env.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\overlays\ci\kustomization.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\observability\kustomization.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\observability\namespace.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\observability\otel-collector.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\observability\prometheus.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\observability\jaeger.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\k8s\observability\grafana.yaml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\scripts\gke-kubeconfig.ps1`

**Interfaces:**
- Consumes: Terraform-provisioned GKE cluster `ota-gke-cluster` (Task 8), built Docker images (Tasks 3–6), native `kubectl` CLI.
- Produces:
  - Pure Kustomize overlays (`kubectl apply -k k8s/overlays/floci-gke`, `kubectl apply -k k8s/observability`) with **zero Helm**.
  - Public GHCR image references (`ghcr.io/rongvangc/ota-<service>:latest`) in `base/`, overridable via Kustomize `images:` transformer in `overlays/floci-gke` and `overlays/ci`.
  - GKE Ingress routing `/api/v1/search` → `search-service:3001`, `/api/v1/bookings` → `booking-service:3002`; NetworkPolicy restricting `mock-suppliers:4000` ingress to `search-service` and `booking-service` pods.
  - Pre-provisioned Grafana dashboard JSON (ConfigMap) displaying search p95 latency, supplier error rate, circuit-breaker state, booking conversion vs Saga compensations, and DLQ depth.

- [ ] **Step 1: Verify or install native `kubectl` CLI on Windows**

Check `kubectl version --client`. If missing, install native `kubectl` (confirming privileged install if needed) and verify `kubectl kustomize --help` works.

- [ ] **Step 2: Author `scripts/gke-kubeconfig.ps1` and verify live GKE cluster access**

Script extracts GKE credentials from Terraform outputs / `gcloud container clusters get-credentials` (pointed at `floci-gcp`) and writes isolated kubeconfig `.kube/floci-gke.yaml`.
Run: `.\scripts\gke-kubeconfig.ps1; kubectl --kubeconfig .kube\floci-gke.yaml get nodes`
Expected: GKE node(s) report `Ready`.

- [ ] **Step 3: Author `k8s/base/`, `k8s/overlays/floci-gke/`, `k8s/overlays/ci/`, and `k8s/observability/`**

Include `livenessProbe` (`/healthz`), `readinessProbe` (`/readyz`), CPU/memory `requests` & `limits`, `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`), `HorizontalPodAutoscaler` for `search-service` & `booking-service`, `NetworkPolicy`, and Prometheus scrape annotations. Validate rendering with `kubectl kustomize k8s/overlays/floci-gke` and `kubectl kustomize k8s/overlays/ci` and `kubectl kustomize k8s/observability`.

- [ ] **Step 4: Deploy application & observability stack to emulated GKE and verify end-to-end**

Run:
```powershell
kubectl --kubeconfig .kube\floci-gke.yaml apply -k k8s\overlays\floci-gke
kubectl --kubeconfig .kube\floci-gke.yaml apply -k k8s\observability
kubectl --kubeconfig .kube\floci-gke.yaml -n ota rollout status deployment/search-service deployment/booking-service deployment/fulfillment-service deployment/mock-suppliers
```
Run `.\scripts\e2e-smoke.ps1` against the GKE Ingress endpoint, verify Prometheus scrapes `/metrics`, verify Jaeger receives end-to-end traces from `booking-service` → `mock-suppliers` → `fulfillment-service`, and test `kubectl rollout undo` on `search-service`.

- [ ] **Step 5: Commit**

```powershell
git add k8s/ scripts/gke-kubeconfig.ps1
git commit -m "feat(k8s): add Kustomize manifests for GKE workloads and observability stack"
```

---

### Task 10: GitHub Actions CI/CD, Public GHCR & Progressive Vietnamese Guides

**Files:**
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\.github\workflows\ci.yml`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\README.md`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docs\guides\01-microservices-and-docker.md`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docs\guides\02-terraform-gcp-infra.md`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docs\guides\03-github-actions-cicd.md`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docs\guides\04-gke-kustomize-operations.md`
- Create: `C:\Users\Sinh_\Projects\traveloka-ota-gcp\docs\guides\05-observability-on-gke.md`

**Interfaces:**
- Consumes: Entire codebase from Tasks 1–9.
- Produces:
  - `.github/workflows/ci.yml` with 4 jobs:
    1. `lint-and-unit`: Node 24, `npm ci`, `npm run typecheck`, `npm run test:unit`.
    2. `integration-and-iac`: `services: floci-gcp: image: floci/floci-gcp:latest (ports: 4588:4588)` → `terraform fmt -check`, `terraform validate`, `terraform apply -auto-approve -var="enable_gke=false"` → run Vitest integration tests against `floci-gcp`.
    3. `k8s-validate`: `kubectl kustomize k8s/overlays/floci-gke`, `kubectl kustomize k8s/overlays/ci`, `kubectl kustomize k8s/observability` (plus `kubeconform` schema validation).
    4. `build-and-push` (runs on `push` to `main`, `needs` jobs 1–3, matrix over the 4 services): `docker/build-push-action` with GHA cache pushing public images `ghcr.io/rongvangc/ota-<service>:sha-<short>` and `:latest` using `GITHUB_TOKEN` (`packages: write`).
  - Vietnamese `README.md` + 5 progressive guides in `docs/guides/`.

- [ ] **Step 1: Author `.github/workflows/ci.yml`**

Configure `permissions: contents: read, packages: write`, exact matrix `["mock-suppliers", "search-service", "booking-service", "fulfillment-service"]`, and `floci-gcp` service container health wait before Terraform & integration tests.

- [ ] **Step 2: Author Vietnamese `README.md` and `docs/guides/01..05.md`**

Each guide includes: mục tiêu học, kiến trúc ngắn gọn, lệnh PowerShell chạy kiểm chứng copy-paste được ngay, kết quả kỳ vọng, và 1 bài tập phá/sửa (chaos/debug exercise — ví dụ bật fault injection, xoay Secret key, cố tình làm hỏng readiness probe, rollback rollout).

- [ ] **Step 3: Run full final verification across the repository**

Run:
```powershell
npm --prefix services run typecheck
npm --prefix services test
terraform -chdir=infra\terraform\envs\floci-local fmt -check -recursive ..\..
terraform -chdir=infra\terraform\envs\floci-local validate
kubectl kustomize k8s\overlays\floci-gke | Out-Null
kubectl kustomize k8s\overlays\ci | Out-Null
kubectl kustomize k8s\observability | Out-Null
```
Expected: All commands exit 0 with zero errors.

- [ ] **Step 4: Commit and prepare GitHub public repo push**

```powershell
git add .github/ README.md docs/guides/
git commit -m "feat(ci,docs): add GitHub Actions CI/CD workflow and Vietnamese learning guides"
```
Confirm with user before pushing to `git@github.com:rongvangc/traveloka-ota-gcp.git` (or provide exact 2-line `git remote add origin` + `git push -u origin main` command once they create the empty public repo `traveloka-ota-gcp` on GitHub).
