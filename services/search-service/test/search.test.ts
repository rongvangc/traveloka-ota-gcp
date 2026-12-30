import { Registry } from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfferSnapshot } from '@ota/shared';
import { buildSearchApp, type OfferStore } from '../src/app';

const BASE_URL = 'http://suppliers.internal:4000';
const HOTEL_SECRET_NAME = 'hotel-supplier-api-key';
const FLIGHT_SECRET_NAME = 'flight-supplier-api-key';

function makeHotelPayload(
  items: Array<Record<string, unknown>> = [
    {
      id: 'htl-dad-1',
      name: 'Furama Resort Danang',
      destination: 'DAD',
      pricePerNightVnd: 4_000_000,
      currency: 'VND',
      availableRooms: 5,
    },
    {
      id: 'htl-dad-2',
      name: 'Sold Out Villa',
      destination: 'DAD',
      pricePerNightVnd: 2_000_000,
      currency: 'VND',
      availableRooms: 0,
    },
  ],
) {
  return { supplier: 'hotel', items };
}

function makeFlightPayload(
  items: Array<Record<string, unknown>> = [
    {
      id: 'flt-dad-1',
      airline: 'Vietnam Airlines',
      flightNumber: 'VN120',
      destination: 'DAD',
      departDate: '2026-06-01',
      returnDate: '2026-06-04',
      priceVnd: 1_500_000,
      currency: 'VND',
      seatsAvailable: 12,
    },
    {
      id: 'flt-dad-2',
      airline: 'Full Flight Air',
      flightNumber: 'FF999',
      destination: 'DAD',
      departDate: '2026-06-01',
      returnDate: '2026-06-04',
      priceVnd: 1_000_000,
      currency: 'VND',
      seatsAvailable: 0,
    },
  ],
) {
  return { supplier: 'flight', items };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createMemoryOfferStore() {
  const saved: OfferSnapshot[] = [];
  const store: OfferStore = {
    async saveOffer(offer: OfferSnapshot): Promise<void> {
      saved.push(offer);
    },
  };
  return { store, saved };
}

function createFakeSecrets(initial: Record<string, string>) {
  const current = new Map<string, string>(Object.entries(initial));
  const invalidate = vi.fn((name: string) => {
    void name;
  });
  const getSecret = vi.fn(async (name: string) => {
    const val = current.get(name);
    if (!val) {
      throw new Error(`Missing secret: ${name}`);
    }
    return val;
  });
  return {
    secrets: { getSecret, invalidate },
    setSecret(name: string, value: string) {
      current.set(name, value);
    },
  };
}

function getHeader(init: RequestInit | undefined, name: string): string | undefined {
  if (!init?.headers) {
    return undefined;
  }
  const headers = new Headers(init.headers);
  return headers.get(name) ?? undefined;
}

describe('search-service', () => {
  const apps: Array<ReturnType<typeof buildSearchApp>> = [];

  function registerApp(app: ReturnType<typeof buildSearchApp>) {
    apps.push(app);
    return app;
  }

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) {
        await app.close();
      }
    }
  });

  it('returns 400 when checkOut <= checkIn or invalid type', async () => {
    const { store, saved } = createMemoryOfferStore();
    const { secrets } = createFakeSecrets({
      [HOTEL_SECRET_NAME]: 'h-key',
      [FLIGHT_SECRET_NAME]: 'f-key',
    });
    const fetchImpl = vi.fn<typeof fetch>();

    const app = registerApp(
      buildSearchApp({
        supplierBaseUrl: BASE_URL,
        offerStore: store,
        secrets,
        registry: new Registry(),
        fetchImpl,
      }),
    );

    const invalidUrls = [
      '/api/v1/search?destination=DAD&checkIn=2026-06-03&checkOut=2026-06-03&type=combo',
      '/api/v1/search?destination=DAD&checkIn=2026-06-05&checkOut=2026-06-03&type=combo',
      '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=train',
      '/api/v1/search?destination=&checkIn=2026-06-01&checkOut=2026-06-03&type=hotel',
      '/api/v1/search?destination=DAD&checkIn=2026-02-31&checkOut=2026-03-03&type=hotel',
      '/api/v1/search?destination=DAD&checkIn=not-a-date&checkOut=2026-06-03',
    ];

    for (const url of invalidUrls) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, `expected 400 for ${url}`).toBe(400);
    }

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('fans out to hotel + flight suppliers in parallel for combo and stores OfferSnapshot in offer store', async () => {
    const fixedNow = Date.parse('2026-05-01T10:00:00.000Z');
    const { store, saved } = createMemoryOfferStore();
    const { secrets } = createFakeSecrets({
      [HOTEL_SECRET_NAME]: 'hotel-secret-v1',
      [FLIGHT_SECRET_NAME]: 'flight-secret-v1',
    });

    let hotelStarted = false;
    let flightStarted = false;
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    const requestedUrls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.startsWith(`${BASE_URL}/hotels/search`)) {
        expect(getHeader(init, 'x-supplier-key')).toBe('hotel-secret-v1');
        hotelStarted = true;
        if (flightStarted) releaseBoth();
        await bothStarted;
        return jsonResponse(makeHotelPayload());
      }
      if (url.startsWith(`${BASE_URL}/flights/search`)) {
        expect(getHeader(init, 'x-supplier-key')).toBe('flight-secret-v1');
        flightStarted = true;
        if (hotelStarted) releaseBoth();
        await bothStarted;
        return jsonResponse(makeFlightPayload());
      }
      return new Response('not found', { status: 404 });
    });

    const registry = new Registry();
    const app = registerApp(
      buildSearchApp({
        supplierBaseUrl: BASE_URL,
        offerStore: store,
        secrets,
        registry,
        fetchImpl,
        now: () => fixedNow,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=dad&checkIn=2026-06-01&checkOut=2026-06-04',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      offers: OfferSnapshot[];
      degradedSuppliers: string[];
    };

    expect(body.degradedSuppliers).toEqual([]);
    expect(hotelStarted).toBe(true);
    expect(flightStarted).toBe(true);
    expect(requestedUrls).toEqual(
      expect.arrayContaining([
        `${BASE_URL}/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-04`,
        `${BASE_URL}/flights/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-04`,
      ]),
    );

    // Only available hotel (1) x available flight (1) = 1 combo offer.
    expect(body.offers).toHaveLength(1);
    const offer = body.offers[0]!;
    expect(offer.type).toBe('combo');
    expect(offer.destination).toBe('DAD');
    expect(offer.checkIn).toBe('2026-06-01');
    expect(offer.checkOut).toBe('2026-06-04');
    // 3 nights * 4,000,000 + 1,500,000 = 13,500,000 VND
    expect(offer.totalPriceVnd).toBe(13_500_000);
    expect(offer.hotel?.id).toBe('htl-dad-1');
    expect(offer.flight?.id).toBe('flt-dad-1');
    expect(offer.createdAt).toBe('2026-05-01T10:00:00.000Z');
    expect(offer.expiresAt).toBe('2026-05-01T10:15:00.000Z');
    expect(saved).toEqual(body.offers);

    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.body).toContain('ota_supplier_requests_total');
    expect(metricsRes.body).toContain('ota_supplier_request_duration_seconds');
    expect(metricsRes.body).toContain('ota_circuit_breaker_state');
    expect(metricsRes.body).toContain('supplier="hotel"');
    expect(metricsRes.body).toContain('supplier="flight"');
  });

  it('supports single-leg hotel and flight searches without undefined optional fields', async () => {
    const { store, saved } = createMemoryOfferStore();
    const { secrets } = createFakeSecrets({
      [HOTEL_SECRET_NAME]: 'h-key',
      [FLIGHT_SECRET_NAME]: 'f-key',
    });

    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/hotels/search')) {
        return jsonResponse(makeHotelPayload());
      }
      return jsonResponse(makeFlightPayload());
    });

    const app = registerApp(
      buildSearchApp({
        supplierBaseUrl: BASE_URL,
        offerStore: store,
        secrets,
        registry: new Registry(),
        fetchImpl,
      }),
    );

    const hotelRes = await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=hotel',
    });
    expect(hotelRes.statusCode).toBe(200);
    const hotelBody = hotelRes.json() as {
      offers: OfferSnapshot[];
      degradedSuppliers: string[];
    };
    expect(hotelBody.degradedSuppliers).toEqual([]);
    expect(hotelBody.offers).toHaveLength(1);
    expect(hotelBody.offers[0]!.type).toBe('hotel');
    expect(hotelBody.offers[0]!.totalPriceVnd).toBe(8_000_000);
    expect('flight' in saved[0]!).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const flightRes = await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=flight',
    });
    expect(flightRes.statusCode).toBe(200);
    const flightBody = flightRes.json() as {
      offers: OfferSnapshot[];
      degradedSuppliers: string[];
    };
    expect(flightBody.degradedSuppliers).toEqual([]);
    expect(flightBody.offers).toHaveLength(1);
    expect(flightBody.offers[0]!.type).toBe('flight');
    expect(flightBody.offers[0]!.totalPriceVnd).toBe(1_500_000);
    expect('hotel' in saved[1]!).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("returns partial results with degradedSuppliers=['flight'] when flight supplier returns 503", async () => {
    const { store, saved } = createMemoryOfferStore();
    const { secrets } = createFakeSecrets({
      [HOTEL_SECRET_NAME]: 'h-key',
      [FLIGHT_SECRET_NAME]: 'f-key',
    });

    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/hotels/search')) {
        return jsonResponse(makeHotelPayload());
      }
      return jsonResponse({ error: 'Service Unavailable' }, 503);
    });

    const app = registerApp(
      buildSearchApp({
        supplierBaseUrl: BASE_URL,
        offerStore: store,
        secrets,
        registry: new Registry(),
        fetchImpl,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      offers: OfferSnapshot[];
      degradedSuppliers: string[];
    };
    expect(body.degradedSuppliers).toEqual(['flight']);
    expect(body.offers).toHaveLength(1);
    expect(body.offers[0]!.type).toBe('hotel');
    expect(body.offers[0]!.hotel?.id).toBe('htl-dad-1');
    expect(body.offers[0]!.totalPriceVnd).toBe(8_000_000);
    expect('flight' in saved[0]!).toBe(false);
    expect(saved).toEqual(body.offers);

    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.body).toMatch(
      /ota_supplier_requests_total\{[^}]*supplier="flight"[^}]*outcome="error"[^}]*\}\s+1/,
    );
    expect(metricsRes.body).toMatch(
      /ota_supplier_requests_total\{[^}]*supplier="hotel"[^}]*outcome="success"[^}]*\}\s+1/,
    );
  });

  it('invalidates Secret Manager cache and retries once when supplier returns 401 (rotated key)', async () => {
    const { store, saved } = createMemoryOfferStore();
    const { secrets, setSecret } = createFakeSecrets({
      [HOTEL_SECRET_NAME]: 'old-hotel-key',
      [FLIGHT_SECRET_NAME]: 'flight-key',
    });

    secrets.invalidate.mockImplementation((name: string) => {
      if (name === HOTEL_SECRET_NAME) {
        setSecret(HOTEL_SECRET_NAME, 'rotated-hotel-key');
      }
    });

    const seenHotelKeys: Array<string | undefined> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/hotels/search')) {
        const key = getHeader(init, 'x-supplier-key');
        seenHotelKeys.push(key);
        if (key === 'rotated-hotel-key') {
          return jsonResponse(makeHotelPayload());
        }
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return jsonResponse(makeFlightPayload());
    });

    const app = registerApp(
      buildSearchApp({
        supplierBaseUrl: BASE_URL,
        offerStore: store,
        secrets,
        registry: new Registry(),
        fetchImpl,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=hotel',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      offers: OfferSnapshot[];
      degradedSuppliers: string[];
    };
    expect(body.degradedSuppliers).toEqual([]);
    expect(body.offers).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(secrets.invalidate).toHaveBeenCalledTimes(1);
    expect(secrets.invalidate).toHaveBeenCalledWith(HOTEL_SECRET_NAME);
    expect(seenHotelKeys).toEqual(['old-hotel-key', 'rotated-hotel-key']);
  });

  it('stops after one key-refresh retry when supplier continues returning 401', async () => {
    const { store } = createMemoryOfferStore();
    const { secrets } = createFakeSecrets({
      [HOTEL_SECRET_NAME]: 'still-bad-key',
      [FLIGHT_SECRET_NAME]: 'flight-key',
    });

    let hotelAttempts = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/hotels/search')) {
        hotelAttempts += 1;
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return jsonResponse(makeFlightPayload());
    });

    const app = registerApp(
      buildSearchApp({
        supplierBaseUrl: BASE_URL,
        offerStore: store,
        secrets,
        registry: new Registry(),
        fetchImpl,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=hotel',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      offers: OfferSnapshot[];
      degradedSuppliers: string[];
    };
    expect(body.offers).toEqual([]);
    expect(body.degradedSuppliers).toEqual(['hotel']);
    expect(secrets.invalidate).toHaveBeenCalledTimes(1);
    expect(hotelAttempts).toBe(2);

    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.body).toMatch(
      /ota_supplier_requests_total\{[^}]*supplier="hotel"[^}]*outcome="auth_error"[^}]*\}\s+1/,
    );
  });

  it('degrades cleanly when supplier returns malformed JSON or times out', async () => {
    // Malformed JSON response body
    {
      const { store } = createMemoryOfferStore();
      const { secrets } = createFakeSecrets({
        [HOTEL_SECRET_NAME]: 'h-key',
        [FLIGHT_SECRET_NAME]: 'f-key',
      });
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes('/hotels/search')) {
          return jsonResponse(makeHotelPayload());
        }
        return new Response('{not-valid-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const app = registerApp(
        buildSearchApp({
          supplierBaseUrl: BASE_URL,
          offerStore: store,
          secrets,
          registry: new Registry(),
          fetchImpl,
        }),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        offers: OfferSnapshot[];
        degradedSuppliers: string[];
      };
      expect(body.degradedSuppliers).toEqual(['flight']);
      expect(body.offers).toHaveLength(1);
      expect(body.offers[0]!.type).toBe('hotel');

      const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
      expect(metricsRes.body).toMatch(
        /ota_supplier_requests_total\{[^}]*supplier="flight"[^}]*outcome="malformed_response"[^}]*\}\s+1/,
      );
    }

    // Invalid JSON schema shape
    {
      const { store } = createMemoryOfferStore();
      const { secrets } = createFakeSecrets({
        [HOTEL_SECRET_NAME]: 'h-key',
        [FLIGHT_SECRET_NAME]: 'f-key',
      });
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes('/hotels/search')) {
          return jsonResponse(makeHotelPayload());
        }
        return jsonResponse({ supplier: 'flight', items: 'not-an-array' });
      });

      const app = registerApp(
        buildSearchApp({
          supplierBaseUrl: BASE_URL,
          offerStore: store,
          secrets,
          registry: new Registry(),
          fetchImpl,
        }),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        offers: OfferSnapshot[];
        degradedSuppliers: string[];
      };
      expect(body.degradedSuppliers).toEqual(['flight']);
      expect(body.offers).toHaveLength(1);
      expect(body.offers[0]!.type).toBe('hotel');
    }

    // Timeout via AbortSignal.timeout
    {
      const { store } = createMemoryOfferStore();
      const { secrets } = createFakeSecrets({
        [HOTEL_SECRET_NAME]: 'h-key',
        [FLIGHT_SECRET_NAME]: 'f-key',
      });
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.includes('/hotels/search')) {
          return jsonResponse(makeHotelPayload());
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('Expected AbortSignal to be passed to fetch'));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(signal.reason),
            { once: true },
          );
        });
      });

      const app = registerApp(
        buildSearchApp({
          supplierBaseUrl: BASE_URL,
          offerStore: store,
          secrets,
          registry: new Registry(),
          fetchImpl,
          supplierTimeoutMs: 50,
          circuitBreakerOptions: { failureThreshold: 5, cooldownMs: 10_000 },
        }),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        offers: OfferSnapshot[];
        degradedSuppliers: string[];
      };
      expect(body.degradedSuppliers).toEqual(['flight']);
      expect(body.offers).toHaveLength(1);
      expect(body.offers[0]!.type).toBe('hotel');

      const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
      expect(metricsRes.body).toMatch(
        /ota_supplier_requests_total\{[^}]*supplier="flight"[^}]*outcome="timeout"[^}]*\}\s+1/,
      );
    }
  });

  it('opens circuit breaker after repeated supplier failures and short-circuits further calls', async () => {
    const { store } = createMemoryOfferStore();
    const { secrets } = createFakeSecrets({
      [HOTEL_SECRET_NAME]: 'h-key',
      [FLIGHT_SECRET_NAME]: 'f-key',
    });

    let flightCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/hotels/search')) {
        return jsonResponse(makeHotelPayload());
      }
      flightCalls += 1;
      return jsonResponse({ error: 'down' }, 503);
    });

    const app = registerApp(
      buildSearchApp({
        supplierBaseUrl: BASE_URL,
        offerStore: store,
        secrets,
        registry: new Registry(),
        fetchImpl,
        circuitBreakerOptions: {
          failureThreshold: 2,
          cooldownMs: 60_000,
        },
      }),
    );

    await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo',
    });
    const callsAfterFirst = flightCalls;
    await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo',
    });
    const callsAfterSecond = flightCalls;
    expect(callsAfterFirst).toBeGreaterThanOrEqual(1);
    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst);

    const thirdRes = await app.inject({
      method: 'GET',
      url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=combo',
    });
    expect(thirdRes.statusCode).toBe(200);
    expect((thirdRes.json() as { degradedSuppliers: string[] }).degradedSuppliers).toEqual([
      'flight',
    ]);
    // Short-circuited: no extra HTTP call to flight supplier on 3rd request.
    expect(flightCalls).toBe(callsAfterSecond);

    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.body).toMatch(
      /ota_circuit_breaker_state\{[^}]*supplier="flight"[^}]*\}\s+2/,
    );
    expect(metricsRes.body).toMatch(
      /ota_supplier_requests_total\{[^}]*supplier="flight"[^}]*outcome="circuit_open"[^}]*\}\s+1/,
    );
  });

  it('cancels unread response bodies on 401, 5xx, and other non-ok supplier responses', async () => {
    function trackedErrorResponse(status: number, cancelSpies: Array<ReturnType<typeof vi.spyOn>>) {
      const response = jsonResponse({ error: `HTTP ${status}` }, status);
      expect(response.body).not.toBeNull();
      cancelSpies.push(vi.spyOn(response.body!, 'cancel'));
      return response;
    }

    // 401 (initial + post-refresh)
    {
      const cancelSpies: Array<ReturnType<typeof vi.spyOn>> = [];
      const { store } = createMemoryOfferStore();
      const { secrets } = createFakeSecrets({
        [HOTEL_SECRET_NAME]: 'bad-key',
        [FLIGHT_SECRET_NAME]: 'flight-key',
      });
      const fetchImpl = vi.fn<typeof fetch>(async () => trackedErrorResponse(401, cancelSpies));

      const app = registerApp(
        buildSearchApp({
          supplierBaseUrl: BASE_URL,
          offerStore: store,
          secrets,
          registry: new Registry(),
          fetchImpl,
        }),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=hotel',
      });
      expect(res.statusCode).toBe(200);
      expect(cancelSpies).toHaveLength(2);
      for (const spy of cancelSpies) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
    }

    // 503 (retry + final failure)
    {
      const cancelSpies: Array<ReturnType<typeof vi.spyOn>> = [];
      const { store } = createMemoryOfferStore();
      const { secrets } = createFakeSecrets({
        [HOTEL_SECRET_NAME]: 'hotel-key',
        [FLIGHT_SECRET_NAME]: 'flight-key',
      });
      const fetchImpl = vi.fn<typeof fetch>(async () => trackedErrorResponse(503, cancelSpies));

      const app = registerApp(
        buildSearchApp({
          supplierBaseUrl: BASE_URL,
          offerStore: store,
          secrets,
          registry: new Registry(),
          fetchImpl,
          supplierMaxRetries: 1,
        }),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=hotel',
      });
      expect(res.statusCode).toBe(200);
      expect(cancelSpies).toHaveLength(2);
      for (const spy of cancelSpies) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
    }

    // Other non-ok (404)
    {
      const cancelSpies: Array<ReturnType<typeof vi.spyOn>> = [];
      const { store } = createMemoryOfferStore();
      const { secrets } = createFakeSecrets({
        [HOTEL_SECRET_NAME]: 'hotel-key',
        [FLIGHT_SECRET_NAME]: 'flight-key',
      });
      const fetchImpl = vi.fn<typeof fetch>(async () => trackedErrorResponse(404, cancelSpies));

      const app = registerApp(
        buildSearchApp({
          supplierBaseUrl: BASE_URL,
          offerStore: store,
          secrets,
          registry: new Registry(),
          fetchImpl,
        }),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03&type=hotel',
      });
      expect(res.statusCode).toBe(200);
      expect(cancelSpies).toHaveLength(1);
      expect(cancelSpies[0]).toHaveBeenCalledTimes(1);
    }
  });
});
