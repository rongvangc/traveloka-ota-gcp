import { flociFetchJson, type GcpConfig } from './config';

export type SecretProvider = (name: string) => Promise<string>;

export interface SecretCacheOptions {
  ttlMs?: number;
  now?: () => number;
}

interface CacheEntry {
  value: string;
  expiresAt: number;
}

interface SecretAccessResponse {
  name?: string;
  payload?: {
    data?: string;
    dataCrc32c?: string | number | null;
  };
}

/**
 * TTL-based in-memory secret cache with singleflight coalescing and explicit invalidation.
 * Generation tracking guarantees that an invalidation occurring during an in-flight read
 * prevents the stale value from being written back into the cache.
 */
export class SecretCacheClient {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly generations = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly provider: SecretProvider,
    options: SecretCacheOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  async getSecret(name: string): Promise<string> {
    const cached = this.cache.get(name);
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }

    const existingPromise = this.inflight.get(name);
    if (existingPromise) {
      return existingPromise;
    }

    const gen = this.generations.get(name) ?? 0;
    const fetchPromise = this.provider(name)
      .then((value) => {
        if ((this.generations.get(name) ?? 0) === gen) {
          this.cache.set(name, {
            value,
            expiresAt: this.now() + this.ttlMs,
          });
        }
        return value;
      })
      .finally(() => {
        if (this.inflight.get(name) === fetchPromise) {
          this.inflight.delete(name);
        }
      });

    this.inflight.set(name, fetchPromise);
    return fetchPromise;
  }

  invalidate(name: string): void {
    this.generations.set(name, (this.generations.get(name) ?? 0) + 1);
    this.cache.delete(name);
    this.inflight.delete(name);
  }
}

function buildSecretAccessUrl(config: GcpConfig, name: string): string {
  const normalized = name.trim();
  if (normalized.startsWith('projects/')) {
    if (normalized.endsWith(':access')) {
      return `${config.flociEndpoint}/v1/${normalized}`;
    }
    if (normalized.includes('/versions/')) {
      return `${config.flociEndpoint}/v1/${normalized}:access`;
    }
    return `${config.flociEndpoint}/v1/${normalized}/versions/latest:access`;
  }
  return `${config.flociEndpoint}/v1/projects/${encodeURIComponent(config.projectId)}/secrets/${encodeURIComponent(normalized)}/versions/latest:access`;
}

/**
 * Secret Manager REST adapter for floci-gcp 0.16.0.
 * Uses direct REST instead of @google-cloud/secret-manager gRPC because floci-gcp 0.16.0
 * omits payload.dataCrc32c (verified in docs/floci-compatibility.md). We intentionally
 * accept responses when dataCrc32c is absent.
 */
export function createSecretManagerProvider(
  config: GcpConfig,
  authToken: string,
): SecretProvider {
  return async (name: string): Promise<string> => {
    const url = buildSecretAccessUrl(config, name);
    const resp = await flociFetchJson<SecretAccessResponse>(url, authToken, {
      method: 'GET',
    });
    const dataB64 = resp.payload?.data;
    if (typeof dataB64 !== 'string') {
      throw new Error(`Secret '${name}' response missing payload.data`);
    }
    return Buffer.from(dataB64, 'base64').toString('utf8');
  };
}

export function createSecretCacheClient(
  config: GcpConfig,
  authToken: string,
  options?: SecretCacheOptions,
): SecretCacheClient {
  return new SecretCacheClient(createSecretManagerProvider(config, authToken), options);
}
