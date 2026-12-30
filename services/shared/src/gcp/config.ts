export interface GcpConfig {
  projectId: string;
  location: string;
  flociEndpoint: string;
  flociHostPort: string;
  voucherBucket: string;
  auditBucket: string;
  bookingTopic: string;
  fulfillmentSub: string;
  kmsKeyRing: string;
  kmsPiiKey: string;
  kmsSignKey: string;
  tasksQueue: string;
  signerServiceAccount: string;
}

export const DEFAULT_FLOCI_TIMEOUT_MS = 10_000;

export interface FlociHttpOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Resolves GCP/floci-gcp configuration from environment variables with local defaults
 * matching scripts/env.ps1 and docker/compose.yaml.
 */
export function resolveGcpConfig(
  env: Record<string, string | undefined> = process.env,
): GcpConfig {
  const projectId =
    env.GOOGLE_CLOUD_PROJECT ||
    env.GCP_PROJECT_ID ||
    env.CLOUDSDK_CORE_PROJECT ||
    'floci-local';

  const location = env.GCP_LOCATION || env.GOOGLE_CLOUD_REGION || 'us-central1';

  const rawEndpoint =
    env.FLOCI_ENDPOINT ||
    env.FLOCI_GCP_BASE_URL ||
    env.STORAGE_EMULATOR_HOST ||
    'http://localhost:4588';

  const flociEndpoint = rawEndpoint.replace(/\/+$/, '');
  const parsedUrl = new URL(flociEndpoint);
  const flociHostPort = parsedUrl.host;

  return {
    projectId,
    location,
    flociEndpoint,
    flociHostPort,
    voucherBucket: env.GCS_VOUCHER_BUCKET || env.VOUCHER_BUCKET || 'ota-vouchers',
    auditBucket: env.GCS_AUDIT_BUCKET || env.AUDIT_BUCKET || 'ota-audit-logs',
    bookingTopic: env.PUBSUB_BOOKING_TOPIC || env.BOOKING_TOPIC || 'booking-events',
    fulfillmentSub:
      env.PUBSUB_FULFILLMENT_SUB || env.FULFILLMENT_SUB || 'booking-events-fulfillment',
    kmsKeyRing: env.KMS_KEY_RING || 'ota-keyring',
    kmsPiiKey: env.KMS_PII_KEY || 'ota-pii-key',
    kmsSignKey: env.KMS_SIGN_KEY || 'ota-voucher-sign-key',
    tasksQueue: env.CLOUD_TASKS_QUEUE || env.TASKS_QUEUE || 'booking-expiry-queue',
    signerServiceAccount:
      env.SIGNER_SERVICE_ACCOUNT ||
      `fulfillment-sa@${projectId}.iam.gserviceaccount.com`,
  };
}

export function getFlociAuthToken(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.GCP_ACCESS_TOKEN || env.CLOUDSDK_AUTH_ACCESS_TOKEN || 'floci';
}

export async function flociFetchJson<T>(
  url: string,
  authToken: string,
  opts: FlociHttpOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${authToken}`,
    ...opts.headers,
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    body = JSON.stringify(opts.body);
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_FLOCI_TIMEOUT_MS;
  const response = await fetch(url, {
    method: opts.method ?? 'GET',
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `floci-gcp request failed: ${opts.method ?? 'GET'} ${url} -> HTTP ${response.status}: ${text}`,
    );
  }

  if (!text) {
    return {} as T;
  }

  return JSON.parse(text) as T;
}
