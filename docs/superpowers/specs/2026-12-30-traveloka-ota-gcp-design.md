# Design Spec: Traveloka-Style OTA Microservices on GCP (`floci-gcp`), Terraform, GKE & Kustomize

**Date:** 2026-12-30
**Project Root:** `C:\Users\Sinh_\Projects\traveloka-ota-gcp` (single standalone folder, outside OneDrive)
**GitHub Repo (Planned):** `https://github.com/rongvangc/traveloka-ota-gcp` (Public)
**Container Registry:** `ghcr.io/rongvangc/ota-*` (Public)
**Status:** Ready for User Approval

---

## 1. Intent & Why

Build a realistic, standalone Traveloka-style Online Travel Agency (OTA) backend microservices platform connecting to multiple external travel suppliers (hotels and flights). This single cohesive project serves as the hands-on vehicle to master:

1. **Production GCP Cloud Infrastructure & DevOps (Primary Focus):** Full GCP service ecosystem emulated locally and in CI at **$0 cost** via `floci-gcp` (including GKE), provisioned declaratively with **Terraform**, operated on Kubernetes with **Kustomize**, automated via **GitHub Actions + GHCR**, and observed via **OpenTelemetry + Prometheus + Grafana + Jaeger/Tempo**.
2. **Real OTA Microservices Architecture (Secondary Focus):** Multi-supplier parallel search with timeout/circuit-breaker/fallback, idempotent combo booking with mini-Saga compensation on partial supplier failure, delayed expiration tasks, and async event-driven e-ticket fulfillment with Dead-Letter Queue (DLQ).

Existing learning repos under OneDrive (including `C:\Users\Sinh_\OneDrive\Desktop\App\Learn\devops-floci-lab`) remain untouched; this project lives cleanly in its own non-OneDrive folder (`C:\Users\Sinh_\Projects\traveloka-ota-gcp`) so `node_modules/`, `.terraform/`, Docker builds, and `.github/workflows/` work without OneDrive sync conflicts or cross-project clutter.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **100% Free ($0) End-to-End Execution:** Zero real GCP account login or billing required. All GCP services — including GKE (`google_container_cluster`) — run via `floci/floci-gcp:latest` locally (on Kiri) and inside GitHub Actions CI.
- **Production-Grade Separation of Concerns:**
  - **Terraform** provisions and destroys all GCP cloud infrastructure (GKE cluster, GCS, Pub/Sub + DLQ, Firestore, Secret Manager, KMS, IAM, Cloud Tasks, Cloud Scheduler, Cloud Logging Sink).
  - **Kustomize** (`kubectl apply -k`) manages all Kubernetes application and observability manifests running *inside* that GKE cluster (`base/` + `overlays/`).
- **3 Core Microservices + 1 Controllable Supplier Simulator:** Lean enough to stay focused on infra/DevOps, yet genuinely distributed with sync HTTP fan-out, mini-Saga rollback, delayed tasks, and async Pub/Sub processing.
- **Public CI/CD Pipeline on GitHub (`rongvangc`):** Automated lint, unit tests, `floci-gcp`-backed integration tests, Terraform validation/plan/apply, Kustomize render validation, and multi-stage Docker image publishing to public `ghcr.io/rongvangc/ota-*` packages (no `imagePullSecrets` needed on GKE).
- **Unified Codebase with Progressive Vietnamese Guides:** One clean codebase on `main` accompanied by step-by-step Vietnamese guides covering Local Microservices → Terraform IaC → GitHub Actions CI/CD → GKE with Kustomize → Observability.

### Non-Goals
- No web or mobile frontend UI (verification uses HTTP APIs, PowerShell walkthrough scripts, and automated Vitest integration suites).
- No real payment gateway or real external airline/hotel GDS integrations.
- No real paid Google Cloud provisioning in this phase (though Terraform modules and Kustomize structure remain GCP-compatible so adding a real GCP overlay later only requires swapping provider endpoints/variables).
- No Helm charts (user explicitly chose **Kustomize**).

### Anti-Goals
- **No OneDrive placement:** Project files, `node_modules/`, and `.terraform/` stay outside OneDrive.
- **No standalone non-GCP K8s shortcut** (such as `kiri k8s` or Minikube bypassing GCP/Terraform) as the primary K8s target. Kubernetes must be provisioned and accessed as a **GKE cluster** via `floci-gcp` (`container.googleapis.com` / `google_container_cluster`) so Terraform + `gcloud` + `kubectl` workflows mirror real GCP.
- **No bloated CRUD features** (user auth/OAuth, reviews, loyalty points, promotions, admin CMS) that bloat code without adding infra or distributed-systems learning value.
- **No hardcoded supplier secrets** in code, `.env` files, or Docker images — supplier API keys must be stored in and fetched from Secret Manager.

---

## 3. Environment, Tooling & Compatibility Policy

- **Host OS & Shell:** Windows 11, Windows PowerShell 5.1 (all helper scripts and guide commands must be PowerShell-compatible).
- **Container Engine:** **Kiri** (`docker context` = `kiri`, Docker `29.9.2`, Compose `v5.8.0`). Image `floci/floci-gcp:latest` is already cached locally.
- **Installed CLIs & Runtimes:** `gcloud 596.0.2`, `Node.js 24.22.1` (installed via `nvm`, activate via `nvm use 24.22.1`), `git 2.53.0` with verified GitHub SSH authentication as user `rongvangc`.
- **Native CLIs (Our Call, enabled by moving out of OneDrive):** Install and use native Windows **`terraform`** and **`kubectl`** (Kustomize is built into `kubectl apply -k`) rather than containerized wrappers. Privileged installs (e.g., `choco install terraform kubernetes-cli`) and creating/pushing the public GitHub repo `rongvangc/traveloka-ota-gcp` will be confirmed with the user (or provided as exact commands when UAC/browser action is needed).
- **Upfront `floci-gcp` Live Capability Gate & Fallback Policy (Our Call):**
  - Before building full adapters or Terraform modules, run a quick live compatibility check against `floci/floci-gcp:latest` (with `/var/run/docker.sock` mounted) covering all 10 GCP services.
  - **GKE (`google_container_cluster`):** **Hard gate.** Because Kiri runs Docker inside a lightweight Linux VM on Windows, mounting `/var/run/docker.sock` to spawn `k3s` backing containers and connecting Windows `kubectl` must be verified up front. If a hard Kiri/`floci-gcp` limitation blocks running real pods on emulated GKE, stop and escalate to the user immediately rather than silently substituting standalone local K8s.
  - **Non-GKE services (Cloud Tasks dispatch, Cloud Scheduler cron firing, Cloud Logging Sink → GCS export, KMS signing, Terraform CRUD):** Always provision and invoke the real GCP API / Terraform resource wherever `floci-gcp` supports it. If a specific background executor (e.g., Cloud Tasks delayed HTTP dispatch or Cloud Scheduler automatic cron trigger) is stub-only in `floci-gcp`, keep the real GCP API/Terraform calls AND pair them with an explicit, transparently documented in-app fallback trigger (e.g., lab trigger endpoint or in-process timer) so the end-to-end OTA flows still execute cleanly without blocking progress. Any emulator-specific SDK flags (insecure gRPC credentials, REST fallback, endpoint overrides) must be encapsulated in `services/shared/`.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. 3 GCP-Native Microservices + `mock-suppliers` on `floci-gcp` GKE** | `search-service`, `booking-service`, `fulfillment-service` + `mock-suppliers` (TypeScript/Node.js). All cloud state/messaging/security/K8s on `floci-gcp`, provisioned via Terraform, deployed via Kustomize. | Balanced scope: genuine distributed microservices (sync HTTP + async Pub/Sub + delayed tasks + tracing) while keeping 100% focus on GCP services, Terraform, GKE, Kustomize, and CI/CD with minimal local/CI resource overhead. | **Selected** |
| **B. 2 Microservices (`booking-api` + `ticket-worker`) + `mock-suppliers`** | Merge search and booking into one API service plus one async worker. | ~30% less service code and faster to reach Terraform/CI, but reduces multi-service routing, inter-service isolation, and distributed tracing value. | Rejected |
| **C. 3 Microservices + External PostgreSQL & Redis alongside `floci-gcp`** | Same 3 services as A, but store bookings in Postgres and cache in Redis instead of Firestore. | Closer to traditional RDBMS OTA backends, but adds heavier containers, SQL migrations, and splits focus away from learning the full GCP stack on `floci-gcp`. | Rejected |

**Explicit user decisions applied to Approach A:**
- Single standalone folder outside OneDrive: `C:\Users\Sinh_\Projects\traveloka-ota-gcp`.
- Public GitHub repo + public GHCR images (`rongvangc`).
- 100% `floci-gcp` ($0, no real GCP billing), including GKE emulation.
- **Terraform** for GCP/GKE infrastructure; **Kustomize** (not Helm) for Kubernetes manifests.
- Backend + Infra only (no frontend UI).

---

## 5. System Architecture

### 5.1 High-Level Flow

```text
Client / Test Runner
        │
        ▼
  [GKE Ingress (Traefik / K8s Ingress)]
     ├── /api/v1/search   ──► search-service (3001)
     │                           ├── Secret Manager (supplier API keys)
     │                           ├── Firestore (offers cache/snapshots)
     │                           └── HTTP fan-out (timeout + circuit breaker) ──► mock-suppliers (4000)
     │                                                                            (Hotel + Flight APIs,
     │                                                                             fault/latency injection)
     └── /api/v1/bookings ──► booking-service (3002)
                                 ├── Secret Manager (supplier API keys)
                                 ├── Cloud KMS (encrypt/decrypt guest PII)
                                 ├── HTTP hold/confirm/cancel (mini-Saga) ──────► mock-suppliers (4000)
                                 ├── Firestore (bookings state + idempotency)
                                 ├── Cloud Tasks (delayed auto-cancel unpaid hold)
                                 └── Pub/Sub topic: booking-events
                                        │
                    ┌───────────────────┴──────────────────────┐
                    ▼                                          ▼
          sub: booking-events-fulfillment           sub: booking-events-audit
          (dead-letter → booking-events-dlq)        (fan-out demo / inspection)
                    │
                    ▼
          fulfillment-service (3003)
            ├── Cloud KMS (sign e-ticket voucher digest)
            ├── Cloud Storage (upload voucher to ota-vouchers bucket)
            ├── IAM SignBlob (generate time-limited download URL)
            ├── Firestore (update booking with voucher metadata)
            └── Cloud Logging (structured audit log ──► Log Sink ──► ota-audit-logs bucket)

  Cloud Scheduler (cron) ──► booking-service (/internal/reconcile) to sweep stale holds / expired offers
```

### 5.2 Microservice Specifications (TypeScript / Node.js 24)

All services run on **Node.js 24 + TypeScript**, using **Fastify** (HTTP), **Zod** (validation), **Pino** (JSON structured logs), and **OpenTelemetry SDK** (distributed tracing + Prometheus `/metrics` endpoint). Every service exposes `/healthz` (liveness), `/readyz` (readiness), and `/metrics`, and handles `SIGTERM`/`SIGINT` with graceful shutdown.

1. **`mock-suppliers` (Port `4000`)**
   - Simulates two independent external travel providers in one lightweight container:
     - **Hotel Supplier (`/hotels/...`):** `GET /hotels/search`, `POST /hotels/hold`, `POST /hotels/confirm`, `POST /hotels/cancel`.
     - **Flight Supplier (`/flights/...`):** `GET /flights/search`, `POST /flights/hold`, `POST /flights/confirm`, `POST /flights/cancel`.
   - Enforces `X-Supplier-Key` authentication (distinct keys for hotel vs flight, matching values provisioned in Secret Manager).
   - Exposes `POST /admin/faults` and `GET /admin/faults` to toggle per-supplier artificial latency (ms), HTTP 500 error rate, or deterministic hold failure — enabling repeatable testing of circuit breakers, timeouts, and Saga compensation.

2. **`search-service` (Port `3001`)**
   - `GET /api/v1/search?destination=<city>&checkIn=<date>&checkOut=<date>&type=hotel|flight|combo`
   - Fetches supplier API keys from **Secret Manager** (in-memory TTL cache so keys rotate without rebuilding images).
   - Fans out parallel requests to Hotel and/or Flight supplier endpoints with strict per-supplier timeout, bounded retry on transient errors, and a circuit breaker.
   - If one supplier fails in a `combo` or multi-supplier search, returns partial available results along with `degradedSuppliers` metadata instead of failing the entire search.
   - Persists generated `offerId` snapshots (price, supplier refs, expiry timestamp) into **Firestore** (`offers` collection) so `booking-service` can validate price/availability at booking time.

3. **`booking-service` (Port `3002`)**
   - `POST /api/v1/bookings` (requires `Idempotency-Key` header):
     - Deduplicates retries via Firestore idempotency record.
     - Validates `offerId` from **Firestore** (`offers`).
     - Encrypts guest PII (`passportNumber` / `nationalId`) using **Cloud KMS** before storing in Firestore (`bookings` collection).
     - Executes **Mini-Saga Hold**: calls `/hotels/hold` and/or `/flights/hold` using keys from **Secret Manager**. If a combo booking holds hotel successfully but flight hold fails, **compensates** immediately by calling `/hotels/cancel`, marks booking `FAILED_COMPENSATED`, and returns a structured supplier error.
     - On hold success: saves booking as `PENDING_PAYMENT` in Firestore and enqueues a delayed HTTP task in **Cloud Tasks** targeting `POST /internal/bookings/:id/expire` (short configurable lab delay, e.g. 60–120s, so learners can watch automatic expiry).
   - `POST /api/v1/bookings/:id/pay`:
     - Confirms supplier holds (`/confirm`), updates Firestore booking status to `CONFIRMED`, and publishes a `booking.confirmed` event to **Pub/Sub** (`booking-events`) with attributes (`eventType`, `bookingType`, W3C traceparent).
   - `POST /internal/bookings/:id/expire`:
     - Idempotently checks if booking is still `PENDING_PAYMENT`; if so, cancels supplier holds, transitions booking to `EXPIRED`, and publishes `booking.cancelled`.
   - `POST /internal/reconcile`:
     - Target for **Cloud Scheduler** cron job sweeping expired `PENDING_PAYMENT` bookings and stale offers.
   - `GET /api/v1/bookings/:id`:
     - Returns booking status, masked guest info, supplier confirmation codes, and voucher metadata once fulfilled.

4. **`fulfillment-service` (Port `3003`)**
   - Subscribes to **Pub/Sub** subscription `booking-events-fulfillment` (with retry policy and **Dead-Letter Topic** `booking-events-dlq`).
   - On `booking.confirmed`:
     - Supports a test flag (`simulateFailure: true` in booking metadata) to fail processing deterministically and demonstrate Pub/Sub redelivery → DLQ routing.
     - Generates an e-ticket/voucher payload (JSON + printable HTML/text), signs its content digest via **Cloud KMS**, and uploads to **Cloud Storage (GCS)** bucket `ota-vouchers`.
     - Generates a time-limited signed download URL via **IAM `SignBlob`** (or emulator-compatible signed URL helper) and records `voucherObjectPath`, `voucherSignature`, and `voucherUrl` back on the booking in **Firestore** (`FULFILLED`).
     - Writes a structured compliance/audit log entry to **Cloud Logging** (routed to `ota-audit-logs` GCS bucket via Log Sink).

### 5.3 GCP Services Coverage Matrix (All on `floci-gcp`)

| GCP Service | Provisioned By | Used By | Purpose in OTA |
|---|---|---|---|
| **GKE (`google_container_cluster`)** | Terraform (`modules/gke`) | All workloads + Observability | Target Kubernetes cluster managed via `gcloud` + `kubectl apply -k` |
| **Cloud Storage (GCS)** | Terraform (`modules/storage`) | `fulfillment-service`, Logging Sink | `ota-vouchers` (versioned e-tickets), `ota-audit-logs` (log archive) |
| **Pub/Sub (+ DLQ)** | Terraform (`modules/pubsub`) | `booking-service`, `fulfillment-service` | `booking-events` topic, `booking-events-fulfillment` & `booking-events-audit` subs, `booking-events-dlq` |
| **Firestore** | Terraform (`modules/firestore`) | All 3 core services | `offers`, `bookings`, `idempotency_keys` collections |
| **Secret Manager** | Terraform (`modules/secrets`) | `search-service`, `booking-service` | `hotel-supplier-api-key`, `flight-supplier-api-key` |
| **Cloud KMS** | Terraform (`modules/kms`) | `booking-service`, `fulfillment-service` | Symmetric key for guest PII encryption; signing/MAC key for voucher authenticity |
| **IAM & Service Accounts** | Terraform (`modules/iam`) | All 3 core services | Dedicated SAs (`search-sa`, `booking-sa`, `fulfillment-sa`) with least-privilege bindings + `SignBlob` |
| **Cloud Tasks** | Terraform (`modules/tasks-scheduler`) | `booking-service` | `booking-expiry-queue` for delayed auto-cancellation of unpaid holds |
| **Cloud Scheduler** | Terraform (`modules/tasks-scheduler`) | `booking-service` | Periodic reconciliation cron calling `/internal/reconcile` |
| **Cloud Logging + Sink** | Terraform (`modules/logging`) | `fulfillment-service` | Structured audit logs routed to `ota-audit-logs` GCS bucket |

---

## 6. Repository Layout, Delivery Model & Progressive Guides

### 6.1 Directory Structure (`C:\Users\Sinh_\Projects\traveloka-ota-gcp\`)

```text
traveloka-ota-gcp/
├── README.md                              # Master overview & quickstart (Vietnamese)
├── .gitignore
├── .github/
│   └── workflows/
│       └── ci.yml                         # Lint, unit tests, floci-gcp integration, Terraform, Kustomize, public GHCR push
├── docker/
│   └── compose.yaml                       # Local dev stack: floci-gcp (with docker.sock) + 4 services
├── services/
│   ├── package.json                       # npm workspaces + root lint/typecheck/test/build scripts
│   ├── shared/                            # GCP/floci SDK helpers, OTel bootstrap, Pino logger, shared types
│   ├── mock-suppliers/                    # Hotel + Flight simulator + /admin/faults
│   ├── search-service/
│   ├── booking-service/
│   └── fulfillment-service/
├── infra/
│   └── terraform/                         # Modular Terraform targeting floci-gcp
│       ├── modules/
│       │   ├── gke/
│       │   ├── storage/
│       │   ├── pubsub/
│       │   ├── firestore/
│       │   ├── secrets/
│       │   ├── kms/
│       │   ├── iam/
│       │   ├── tasks-scheduler/
│       │   └── logging/
│       └── envs/
│           └── floci-local/               # Provider custom endpoints → localhost:4588 & container.localhost:4588
├── k8s/                                   # Kustomize manifests (NO Helm)
│   ├── base/                              # Namespace, Deployments, Services, Ingress, ConfigMaps, Probes, Limits, HPA, NetworkPolicy
│   ├── overlays/
│   │   ├── floci-gke/                     # Patches wiring pods to floci-gcp + public GHCR image tags
│   │   └── ci/                            # Ephemeral tags for CI kustomize validation
│   └── observability/                     # OTel Collector, Prometheus, Grafana, Jaeger/Tempo (Kustomize)
├── scripts/
│   ├── env.ps1                            # Dot-sourced PowerShell env targeting floci-gcp
│   ├── verify-floci-capabilities.ps1      # Upfront live capability probe for all 10 GCP services + GKE
│   └── e2e-smoke.ps1                      # End-to-end OTA scenario walkthrough (search, combo saga, fault, expiry, DLQ)
└── docs/
    ├── guides/                            # Progressive step-by-step guides in Vietnamese
    │   ├── 01-microservices-and-docker.md
    │   ├── 02-terraform-gcp-infra.md
    │   ├── 03-github-actions-cicd.md
    │   ├── 04-gke-kustomize-operations.md
    │   └── 05-observability-on-gke.md
    └── superpowers/specs/
        └── 2026-12-30-traveloka-ota-gcp-design.md
```

### 6.2 Delivery Model (Our Call)
- **Single unified codebase on `main`:** All layers (services with OTel/metrics/health hooks, Dockerfiles/Compose, Terraform, Kustomize, GitHub Actions, Observability) live together cleanly on `main`.
- **Progressive learning path via `docs/guides/` (Vietnamese):**
  1. `01-microservices-and-docker.md`: Multi-stage Dockerfiles, Compose stack, `floci-gcp` SDK integration, testing search fan-out, circuit breaker, Saga compensation, expiry, and DLQ.
  2. `02-terraform-gcp-infra.md`: Provisioning & destroying all 10 GCP services (including `google_container_cluster` GKE) with Terraform against `floci-gcp`.
  3. `03-github-actions-cicd.md`: Connecting to public `github.com/rongvangc/traveloka-ota-gcp`, running CI (`floci-gcp` service container, integration tests, Terraform check, Kustomize validation), and publishing public images to `ghcr.io/rongvangc/ota-*`.
  4. `04-gke-kustomize-operations.md`: Fetching GKE credentials from `floci-gcp`, deploying with `kubectl apply -k k8s/overlays/floci-gke`, testing Ingress routing, Probes, HPA autoscaling, NetworkPolicy, RollingUpdate, and `kubectl rollout undo`.
  5. `05-observability-on-gke.md`: Deploying OTel Collector + Prometheus + Grafana + Jaeger/Tempo via Kustomize, tracing requests end-to-end across HTTP + Pub/Sub, and inspecting supplier error & Saga metrics.

---

## 7. Left to the Builder

The following implementation details are intentionally left to the engineering plan and implementation phase:

- Exact TypeScript compiler options, ESLint/Prettier config, and npm workspace scripts.
- Exact Zod request/response schemas, mock hotel/flight fixture datasets, and circuit-breaker thresholds/window sizes.
- Exact `floci-gcp` SDK client constructor options (gRPC insecure credentials vs REST fallback, emulator env vars vs explicit `apiEndpoint`) validated live via `scripts/verify-floci-capabilities.ps1`.
- Exact Terraform `hashicorp/google` provider version pinning and exact `*_custom_endpoint` URL suffixes validated against the running `floci-gcp` container.
- Exact Prometheus metric names, OTel Collector pipeline YAML, and Grafana dashboard JSON layout.
