import { describe, expect, it, vi } from 'vitest';
import { SecretCacheClient } from '../src/gcp/secrets';

describe('SecretCacheClient', () => {
  it('caches fetched secret within TTL without re-calling provider', async () => {
    let currentTime = 1_000;
    const provider = vi.fn(async (name: string) => `value-for-${name}`);
    const cache = new SecretCacheClient(provider, {
      ttlMs: 30_000,
      now: () => currentTime,
    });

    const first = await cache.getSecret('hotel-api-key');
    currentTime += 10_000;
    const second = await cache.getSecret('hotel-api-key');

    expect(first).toBe('value-for-hotel-api-key');
    expect(second).toBe('value-for-hotel-api-key');
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith('hotel-api-key');
  });

  it('re-fetches secret after invalidate(name) or TTL expiry', async () => {
    let currentTime = 1_000;
    let version = 1;
    const provider = vi.fn(async () => `rotated-secret-v${version}`);
    const cache = new SecretCacheClient(provider, {
      ttlMs: 30_000,
      now: () => currentTime,
    });

    expect(await cache.getSecret('flight-api-key')).toBe('rotated-secret-v1');
    expect(provider).toHaveBeenCalledTimes(1);

    // Explicit invalidation returns rotated value immediately within TTL
    version = 2;
    cache.invalidate('flight-api-key');
    expect(await cache.getSecret('flight-api-key')).toBe('rotated-secret-v2');
    expect(provider).toHaveBeenCalledTimes(2);

    // TTL expiry returns rotated value without explicit invalidation
    version = 3;
    currentTime += 30_001;
    expect(await cache.getSecret('flight-api-key')).toBe('rotated-secret-v3');
    expect(provider).toHaveBeenCalledTimes(3);
  });

  it('does not evict unrelated cached secrets when invalidating one name', async () => {
    const provider = vi.fn(async (name: string) => `${name}-val`);
    const cache = new SecretCacheClient(provider, { ttlMs: 30_000 });

    await cache.getSecret('secret-a');
    await cache.getSecret('secret-b');
    expect(provider).toHaveBeenCalledTimes(2);

    cache.invalidate('secret-a');

    await cache.getSecret('secret-a');
    await cache.getSecret('secret-b');
    expect(provider).toHaveBeenCalledTimes(3);
    expect(provider).toHaveBeenLastCalledWith('secret-a');
  });

  it('coalesces concurrent reads for the same missing secret', async () => {
    let resolveFetch!: (val: string) => void;
    const provider = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const cache = new SecretCacheClient(provider, { ttlMs: 30_000 });

    const p1 = cache.getSecret('shared-key');
    const p2 = cache.getSecret('shared-key');
    resolveFetch('coalesced-val');

    const [v1, v2] = await Promise.all([p1, p2]);
    expect(v1).toBe('coalesced-val');
    expect(v2).toBe('coalesced-val');
    expect(provider).toHaveBeenCalledTimes(1);
  });
});
