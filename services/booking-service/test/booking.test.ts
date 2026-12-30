import { Registry } from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BookingEvent,
  BookingRecord,
  BookingStatus,
  EnqueueBookingExpiryParams,
  OfferSnapshot,
} from '@ota/shared';
import { buildBookingApp, type BookingStore } from '../src/app';

const BASE_URL = 'http://suppliers.internal:4000';
const SELF_BASE_URL = 'http://booking-service.internal:3002';
const HOTEL_SECRET_NAME = 'hotel-supplier-api-key';
const FLIGHT_SECRET_NAME = 'flight-supplier-api-key';
const BASE_NOW = Date.parse('2026-06-01T08:00:00.000Z');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeComboOffer(overrides: Partial<OfferSnapshot> = {}): OfferSnapshot {
  return {
    offerId: 'off-combo-1',
    type: 'combo',
    destination: 'DAD',
    checkIn: '2026-06-10',
    checkOut: '2026-06-13',
    hotel: {
      id: 'htl-dad-1',
      name: 'Furama Resort Danang',
      pricePerNightVnd: 4_000_000,
    },
    flight: {
      id: 'flt-dad-1',
      airline: 'Vietnam Airlines',
      flightNumber: 'VN120',
      priceVnd: 1_500_000,
    },
    totalPriceVnd: 13_500_000,
    createdAt: new Date(BASE_NOW - 60_000).toISOString(),
    expiresAt: new Date(BASE_NOW + 15 * 60_000).toISOString(),
    ...overrides,
  };
}

function makeGuestPayload(overrides: Partial<{ fullName: string; email: string; passportNumber: string }> = {}) {
  return {
    fullName: 'Nguyen Van A',
    email: 'nguyenvana@example.com',
    passportNumber: 'B9876543',
    ...overrides,
  };
}

function getHeader(init: RequestInit | undefined, name: string): string | undefined {
  if (!init?.headers) {
    return undefined;
  }
  const headers = new Headers(init.headers);
  return headers.get(name) ?? undefined;
}

function createMemoryStore(initialOffers: OfferSnapshot[] = []) {
  const offers = new Map<string, OfferSnapshot>(
    initialOffers.map((offer) => [offer.offerId, structuredClone(offer)]),
  );
  const bookings = new Map<string, BookingRecord>();
  const idempotencyKeys = new Map<string, string>();

  const store: BookingStore = {
    async getOffer(offerId: string): Promise<OfferSnapshot | null> {
      const offer = offers.get(offerId);
      return offer ? structuredClone(offer) : null;
    },
    async getBooking(bookingId: string): Promise<BookingRecord | null> {
      const record = bookings.get(bookingId);
      return record ? structuredClone(record) : null;
    },
    async getBookingIdByIdempotencyKey(key: string): Promise<string | null> {
      return idempotencyKeys.get(key) ?? null;
    },
    async saveBookingWithIdempotency(booking: BookingRecord) {
      const existingBookingId = idempotencyKeys.get(booking.idempotencyKey);
      if (existingBookingId) {
        return { created: false as const, existingBookingId };
      }
      bookings.set(booking.bookingId, structuredClone(booking));
      idempotencyKeys.set(booking.idempotencyKey, booking.bookingId);
      return { created: true as const, booking: structuredClone(booking) };
    },
    async saveBooking(booking: BookingRecord): Promise<void> {
      bookings.set(booking.bookingId, structuredClone(booking));
    },
    async transitionBookingStatus(
      bookingId: string,
      expectedStatus: BookingStatus,
      updatedBooking: BookingRecord,
    ) {
      const current = bookings.get(bookingId);
      if (!current) {
        return { transitioned: false as const, booking: null };
      }
      if (current.status !== expectedStatus) {
        return { transitioned: false as const, booking: structuredClone(current) };
      }
      const next = structuredClone(updatedBooking);
      bookings.set(bookingId, next);
      return { transitioned: true as const, booking: structuredClone(next) };
    },
    async findExpiredPendingBookings(nowIso: string): Promise<BookingRecord[]> {
      const cutoff = Date.parse(nowIso);
      const expired: BookingRecord[] = [];
      for (const record of bookings.values()) {
        if (record.status === 'PENDING_PAYMENT' && Date.parse(record.expiresAt) <= cutoff) {
          expired.push(structuredClone(record));
        }
      }
      return expired;
    },
  };

  return { store, offers, bookings, idempotencyKeys };
}

function createHarness(
  options: {
    offers?: OfferSnapshot[];
    fetchImpl?: typeof fetch;
    holdTtlSeconds?: number;
    enableLocalExpiryTimer?: boolean;
    now?: () => number;
    secrets?: Record<string, string>;
  } = {},
) {
  let currentTime = BASE_NOW;
  const now = options.now ?? (() => currentTime);
  const mem = createMemoryStore(options.offers ?? [makeComboOffer()]);
  const registry = new Registry();

  const secretMap = new Map<string, string>(
    Object.entries(
      options.secrets ?? {
        [HOTEL_SECRET_NAME]: 'hotel-key-v1',
        [FLIGHT_SECRET_NAME]: 'flight-key-v1',
      },
    ),
  );
  const secrets = {
    getSecret: vi.fn(async (name: string) => {
      const val = secretMap.get(name);
      if (!val) {
        throw new Error(`Missing secret: ${name}`);
      }
      return val;
    }),
    invalidate: vi.fn((name: string) => {
      void name;
    }),
  };

  const kms = {
    encryptPii: vi.fn(async (plaintext: string) =>
      `enc:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
    ),
    decryptPii: vi.fn(async (ciphertext: string) =>
      Buffer.from(ciphertext.replace(/^enc:/, ''), 'base64').toString('utf8'),
    ),
    signDigest: vi.fn(async () => 'sig-stub'),
  };

  const publishedEvents: BookingEvent[] = [];
  const pubsub = {
    publishBookingEvent: vi.fn(async (event: BookingEvent) => {
      publishedEvents.push(event);
      return `msg-${publishedEvents.length}`;
    }),
  };

  const enqueuedTasks: EnqueueBookingExpiryParams[] = [];
  const tasks = {
    enqueueBookingExpiry: vi.fn(async (params: EnqueueBookingExpiryParams) => {
      enqueuedTasks.push(params);
      return { taskName: `projects/floci-local/locations/us-central1/queues/booking-expiry/tasks/${enqueuedTasks.length}` };
    }),
  };

  const calls: Array<{ url: string; method: string; supplierKey?: string; body: Record<string, unknown> }> = [];
  const defaultFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const supplierKey = getHeader(init, 'X-Supplier-Key');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url, method, supplierKey, body });

    if (url === `${BASE_URL}/hotels/hold`) {
      return jsonResponse({ holdId: 'htl-hold-1', status: 'HELD', supplierRef: 'HTL-001', expiresAt: new Date(now() + 900_000).toISOString() }, 201);
    }
    if (url === `${BASE_URL}/flights/hold`) {
      return jsonResponse({ holdId: 'flt-hold-1', status: 'HELD', supplierRef: 'FLT-001', expiresAt: new Date(now() + 900_000).toISOString() }, 201);
    }
    if (url === `${BASE_URL}/hotels/confirm`) {
      return jsonResponse({ holdId: body.holdId, status: 'CONFIRMED', supplierRef: 'HTL-001' });
    }
    if (url === `${BASE_URL}/flights/confirm`) {
      return jsonResponse({ holdId: body.holdId, status: 'CONFIRMED', supplierRef: 'FLT-001' });
    }
    if (url === `${BASE_URL}/hotels/cancel`) {
      return jsonResponse({ holdId: body.holdId, status: 'CANCELLED', supplierRef: 'HTL-001' });
    }
    if (url === `${BASE_URL}/flights/cancel`) {
      return jsonResponse({ holdId: body.holdId, status: 'CANCELLED', supplierRef: 'FLT-001' });
    }
    return jsonResponse({ error: 'Not Found' }, 404);
  };

  const app = buildBookingApp({
    store: mem.store,
    secrets,
    kms,
    pubsub,
    tasks,
    supplierBaseUrl: BASE_URL,
    selfBaseUrl: SELF_BASE_URL,
    fetchImpl: options.fetchImpl ?? defaultFetch,
    registry,
    holdTtlSeconds: options.holdTtlSeconds ?? 120,
    enableLocalExpiryTimer: options.enableLocalExpiryTimer ?? false,
    now,
  });

  return {
    app,
    registry,
    store: mem.store,
    offers: mem.offers,
    bookings: mem.bookings,
    idempotencyKeys: mem.idempotencyKeys,
    secrets,
    secretMap,
    kms,
    pubsub,
    publishedEvents,
    tasks,
    enqueuedTasks,
    calls,
    advanceTimeMs(ms: number) {
      currentTime += ms;
    },
    getNow() {
      return currentTime;
    },
  };
}

describe('booking-service', () => {
  const appsToClose: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (appsToClose.length > 0) {
      const app = appsToClose.pop();
      await app?.close();
    }
    vi.useRealTimers();
  });

  it('returns 400 when Idempotency-Key header is missing', async () => {
    const h = createHarness();
    appsToClose.push(h.app);

    const missing = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    expect(missing.statusCode).toBe(400);

    const blank = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': '   ' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    expect(blank.statusCode).toBe(400);

    expect(h.kms.encryptPii).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it('returns existing booking without duplicate supplier holds when Idempotency-Key is repeated', async () => {
    const h = createHarness();
    appsToClose.push(h.app);

    const first = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-combo-1' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    expect(first.statusCode).toBe(201);
    const created = first.json();

    expect(h.kms.encryptPii).toHaveBeenCalledTimes(1);
    expect(h.calls).toHaveLength(2);
    expect(h.enqueuedTasks).toHaveLength(1);

    const repeat = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-combo-1' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    expect(repeat.statusCode).toBe(200);
    const repeated = repeat.json();
    expect(repeated.bookingId).toBe(created.bookingId);
    expect(repeated.status).toBe('PENDING_PAYMENT');
    expect(repeated.totalPriceVnd).toBe(13_500_000);
    expect(repeated.guest?.passportCiphertext).toBeUndefined();
    expect(repeated.guest?.passportNumber).toBeUndefined();
    expect(repeated.guest?.passportMasked).toBe('***6543');

    // No duplicate KMS encryption, supplier holds, or Cloud Tasks enqueue.
    expect(h.kms.encryptPii).toHaveBeenCalledTimes(1);
    expect(h.calls).toHaveLength(2);
    expect(h.enqueuedTasks).toHaveLength(1);
  });

  it('returns 404 for unknown offerId and 410 for expired offerId before calling KMS or suppliers', async () => {
    const expiredOffer = makeComboOffer({
      offerId: 'off-expired-1',
      expiresAt: new Date(BASE_NOW - 1_000).toISOString(),
    });
    const h = createHarness({ offers: [expiredOffer] });
    appsToClose.push(h.app);

    const notFound = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-404' },
      payload: { offerId: 'off-does-not-exist', guest: makeGuestPayload() },
    });
    expect(notFound.statusCode).toBe(404);

    const gone = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-410' },
      payload: { offerId: 'off-expired-1', guest: makeGuestPayload() },
    });
    expect(gone.statusCode).toBe(410);

    expect(h.kms.encryptPii).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
    expect(h.tasks.enqueueBookingExpiry).not.toHaveBeenCalled();
  });

  it('creates PENDING_PAYMENT combo booking, encrypts passportNumber via KMS (no plaintext stored), and enqueues Cloud Tasks expiry', async () => {
    const h = createHarness({ holdTtlSeconds: 180 });
    appsToClose.push(h.app);

    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-create-1' },
      payload: {
        offerId: 'off-combo-1',
        guest: makeGuestPayload({ passportNumber: 'C1239876' }),
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.bookingId).toMatch(/^bk-/);
    expect(body.status).toBe('PENDING_PAYMENT');
    expect(body.totalPriceVnd).toBe(13_500_000);
    expect(body.expiresAt).toBe(new Date(BASE_NOW + 180_000).toISOString());
    expect(body.supplierHolds).toEqual({
      hotelHoldId: 'htl-hold-1',
      flightHoldId: 'flt-hold-1',
    });

    expect(h.kms.encryptPii).toHaveBeenCalledWith('C1239876');

    const stored = h.bookings.get(body.bookingId);
    expect(stored).toBeDefined();
    expect(stored?.guest.passportMasked).toBe('***9876');
    expect(stored?.guest.passportCiphertext).toBe(
      `enc:${Buffer.from('C1239876', 'utf8').toString('base64')}`,
    );
    expect(JSON.stringify(stored)).not.toContain('C1239876');
    expect(h.idempotencyKeys.get('idem-create-1')).toBe(body.bookingId);

    // Supplier requests carry keys fetched from Secret Manager and exact item IDs.
    expect(h.calls).toEqual([
      {
        url: `${BASE_URL}/hotels/hold`,
        method: 'POST',
        supplierKey: 'hotel-key-v1',
        body: {
          itemId: 'htl-dad-1',
          checkIn: '2026-06-10',
          checkOut: '2026-06-13',
          guestName: 'Nguyen Van A',
        },
      },
      {
        url: `${BASE_URL}/flights/hold`,
        method: 'POST',
        supplierKey: 'flight-key-v1',
        body: {
          itemId: 'flt-dad-1',
          checkIn: '2026-06-10',
          checkOut: '2026-06-13',
          guestName: 'Nguyen Van A',
        },
      },
    ]);

    expect(h.enqueuedTasks).toEqual([
      {
        bookingId: body.bookingId,
        targetUrl: `${SELF_BASE_URL}/internal/bookings/${body.bookingId}/expire`,
        delaySeconds: 180,
      },
    ]);

    const metrics = await h.registry.metrics();
    expect(metrics).toMatch(/ota_bookings_total\{status="PENDING_PAYMENT",type="combo"\}\s+1/);
  });

  it('compensates hotel hold when flight hold fails and marks booking FAILED_COMPENSATED', async () => {
    const calls: string[] = [];
    const h = createHarness({
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        calls.push(url);
        if (url === `${BASE_URL}/hotels/hold`) {
          return jsonResponse({ holdId: 'htl-hold-9', status: 'HELD', supplierRef: 'HTL-009', expiresAt: new Date(BASE_NOW + 900_000).toISOString() }, 201);
        }
        if (url === `${BASE_URL}/flights/hold`) {
          return jsonResponse({ error: 'Service Unavailable' }, 503);
        }
        if (url === `${BASE_URL}/hotels/cancel`) {
          expect(JSON.parse(String(init?.body))).toEqual({ holdId: 'htl-hold-9' });
          return jsonResponse({ holdId: 'htl-hold-9', status: 'CANCELLED', supplierRef: 'HTL-009' });
        }
        return jsonResponse({}, 404);
      },
    });
    appsToClose.push(h.app);

    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-comp-ok' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });

    expect(res.statusCode).toBe(502);
    const body = res.json();
    expect(body.status).toBe('FAILED_COMPENSATED');
    expect(body.bookingId).toMatch(/^bk-/);
    expect(typeof body.error).toBe('string');

    expect(calls).toEqual([
      `${BASE_URL}/hotels/hold`,
      `${BASE_URL}/flights/hold`,
      `${BASE_URL}/hotels/cancel`,
    ]);
    expect(h.bookings.get(body.bookingId)?.status).toBe('FAILED_COMPENSATED');
    expect(h.tasks.enqueueBookingExpiry).not.toHaveBeenCalled();

    const metrics = await h.registry.metrics();
    expect(metrics).toMatch(/ota_saga_compensations_total\{outcome="compensated"\}\s+1/);
    expect(metrics).toMatch(/ota_bookings_total\{status="FAILED_COMPENSATED",type="combo"\}\s+1/);
  });

  it('marks booking COMPENSATION_FAILED when hotel cancel also fails during rollback', async () => {
    const h = createHarness({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === `${BASE_URL}/hotels/hold`) {
          return jsonResponse({ holdId: 'htl-hold-fail', status: 'HELD', supplierRef: 'HTL-FAIL', expiresAt: new Date(BASE_NOW + 900_000).toISOString() }, 201);
        }
        if (url === `${BASE_URL}/flights/hold`) {
          return jsonResponse({ error: 'Flight Down' }, 503);
        }
        if (url === `${BASE_URL}/hotels/cancel`) {
          return jsonResponse({ error: 'Hotel Cancel Down' }, 500);
        }
        return jsonResponse({}, 404);
      },
    });
    appsToClose.push(h.app);

    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-comp-fail' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });

    expect(res.statusCode).toBe(502);
    const body = res.json();
    expect(body.status).toBe('COMPENSATION_FAILED');
    expect(body.bookingId).toMatch(/^bk-/);
    expect(typeof body.error).toBe('string');
    expect(h.bookings.get(body.bookingId)?.status).toBe('COMPENSATION_FAILED');
    expect(h.bookings.get(body.bookingId)?.supplierHolds.hotelHoldId).toBe('htl-hold-fail');
    expect(h.tasks.enqueueBookingExpiry).not.toHaveBeenCalled();

    const metrics = await h.registry.metrics();
    expect(metrics).toMatch(/ota_saga_compensations_total\{outcome="failed"\}\s+1/);
    expect(metrics).toMatch(/ota_bookings_total\{status="COMPENSATION_FAILED",type="combo"\}\s+1/);
  });

  it('confirms holds and publishes booking.confirmed on /pay; repeat /pay is idempotent without duplicate Pub/Sub publish', async () => {
    const h = createHarness();
    appsToClose.push(h.app);

    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-pay-1' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const { bookingId } = createRes.json();

    h.calls.length = 0;
    const pay1 = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${bookingId}/pay`,
    });
    expect(pay1.statusCode).toBe(200);
    expect(pay1.json()).toEqual({
      bookingId,
      status: 'CONFIRMED',
      supplierHolds: {
        hotelHoldId: 'htl-hold-1',
        flightHoldId: 'flt-hold-1',
        hotelConfirmRef: 'HTL-001',
        flightConfirmRef: 'FLT-001',
      },
    });
    expect(h.calls.map((c) => c.url)).toEqual([
      `${BASE_URL}/hotels/confirm`,
      `${BASE_URL}/flights/confirm`,
    ]);
    expect(h.publishedEvents).toHaveLength(1);
    expect(h.publishedEvents[0]).toMatchObject({
      eventType: 'booking.confirmed',
      bookingId,
      bookingType: 'combo',
    });

    // Repeat /pay must NOT re-call /confirm or republish Pub/Sub event.
    h.calls.length = 0;
    const pay2 = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${bookingId}/pay`,
    });
    expect(pay2.statusCode).toBe(200);
    expect(pay2.json()).toEqual({ bookingId, status: 'CONFIRMED' });
    expect(h.calls).toHaveLength(0);
    expect(h.publishedEvents).toHaveLength(1);

    // FULFILLED booking is also idempotent on /pay.
    const stored = h.bookings.get(bookingId)!;
    h.bookings.set(bookingId, { ...stored, status: 'FULFILLED' });
    const pay3 = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${bookingId}/pay`,
    });
    expect(pay3.statusCode).toBe(200);
    expect(pay3.json()).toEqual({ bookingId, status: 'FULFILLED' });
    expect(h.calls).toHaveLength(0);
    expect(h.publishedEvents).toHaveLength(1);
  });

  it('returns 409 Conflict when calling /pay on EXPIRED or FAILED_COMPENSATED booking', async () => {
    const h = createHarness({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === `${BASE_URL}/hotels/hold`) {
          return jsonResponse({ holdId: 'htl-hold-x', status: 'HELD', supplierRef: 'HTL-X', expiresAt: new Date(BASE_NOW + 900_000).toISOString() }, 201);
        }
        if (url === `${BASE_URL}/flights/hold`) {
          return jsonResponse({ error: 'boom' }, 503);
        }
        if (url === `${BASE_URL}/hotels/cancel`) {
          return jsonResponse({ holdId: 'htl-hold-x', status: 'CANCELLED', supplierRef: 'HTL-X' });
        }
        if (url === `${BASE_URL}/hotels/confirm` || url === `${BASE_URL}/flights/confirm`) {
          throw new Error('confirm must never be called on non-payable booking');
        }
        return jsonResponse({}, 404);
      },
    });
    appsToClose.push(h.app);

    const failedRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-failed-pay' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const failedBookingId = failedRes.json().bookingId;

    const payFailed = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${failedBookingId}/pay`,
    });
    expect(payFailed.statusCode).toBe(409);
    expect(h.publishedEvents).toHaveLength(0);

    // Seed an EXPIRED booking and verify /pay returns 409.
    const expiredBooking: BookingRecord = {
      bookingId: 'bk-expired-1',
      idempotencyKey: 'idem-exp-1',
      offerId: 'off-combo-1',
      type: 'combo',
      status: 'EXPIRED',
      guest: {
        fullName: 'Test User',
        email: 'test@example.com',
        passportCiphertext: 'enc:secret',
        passportMasked: '***1234',
      },
      totalPriceVnd: 13_500_000,
      supplierHolds: { hotelHoldId: 'htl-h1', flightHoldId: 'flt-h1' },
      createdAt: new Date(BASE_NOW - 300_000).toISOString(),
      updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
      expiresAt: new Date(BASE_NOW - 60_000).toISOString(),
    };
    h.bookings.set(expiredBooking.bookingId, expiredBooking);

    const payExpired = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${expiredBooking.bookingId}/pay`,
    });
    expect(payExpired.statusCode).toBe(409);
    expect(h.publishedEvents).toHaveLength(0);

    // Seed an overdue PENDING_PAYMENT booking and verify /pay expires it, cancels holds, and returns 409.
    const cancelledUrls: string[] = [];
    const h2 = createHarness({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/cancel')) {
          cancelledUrls.push(url);
          return jsonResponse({ status: 'CANCELLED', supplierRef: 'REF' });
        }
        throw new Error(`Unexpected supplier call: ${url}`);
      },
    });
    appsToClose.push(h2.app);
    h2.bookings.set('bk-overdue-pay', {
      ...expiredBooking,
      bookingId: 'bk-overdue-pay',
      status: 'PENDING_PAYMENT',
    });
    const payOverdue = await h2.app.inject({
      method: 'POST',
      url: '/api/v1/bookings/bk-overdue-pay/pay',
    });
    expect(payOverdue.statusCode).toBe(409);
    expect(h2.bookings.get('bk-overdue-pay')?.status).toBe('EXPIRED');
    expect(cancelledUrls).toEqual([
      `${BASE_URL}/hotels/cancel`,
      `${BASE_URL}/flights/cancel`,
    ]);
    expect(h2.publishedEvents).toHaveLength(1);
    expect(h2.publishedEvents[0]?.eventType).toBe('booking.cancelled');
  });

  it('expires PENDING_PAYMENT booking on /internal/bookings/:id/expire and sweeps overdue holds on /internal/reconcile', async () => {
    const h = createHarness({ holdTtlSeconds: 60 });
    appsToClose.push(h.app);

    const res1 = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-exp-direct' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const bk1 = res1.json().bookingId;

    h.calls.length = 0;
    const exp1 = await h.app.inject({
      method: 'POST',
      url: `/internal/bookings/${bk1}/expire`,
    });
    expect(exp1.statusCode).toBe(200);
    expect(exp1.json()).toEqual({ bookingId: bk1, status: 'EXPIRED', expired: true });
    expect(h.calls.map((c) => c.url)).toEqual([
      `${BASE_URL}/hotels/cancel`,
      `${BASE_URL}/flights/cancel`,
    ]);
    expect(h.publishedEvents).toHaveLength(1);
    expect(h.publishedEvents[0]).toMatchObject({
      eventType: 'booking.cancelled',
      bookingId: bk1,
      bookingType: 'combo',
    });

    // Repeat expire is idempotent.
    h.calls.length = 0;
    const exp1Again = await h.app.inject({
      method: 'POST',
      url: `/internal/bookings/${bk1}/expire`,
    });
    expect(exp1Again.statusCode).toBe(200);
    expect(exp1Again.json()).toEqual({ bookingId: bk1, status: 'EXPIRED', expired: false });
    expect(h.calls).toHaveLength(0);
    expect(h.publishedEvents).toHaveLength(1);

    // Create two more bookings: advance time past bk2/bk3 TTL, leave bk4 fresh.
    const res2 = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-rec-1' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const bk2 = res2.json().bookingId;

    h.advanceTimeMs(90_000);
    const res3 = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-rec-fresh' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const bk3 = res3.json().bookingId;

    const reconcileRes = await h.app.inject({
      method: 'POST',
      url: '/internal/reconcile',
    });
    expect(reconcileRes.statusCode).toBe(200);
    expect(reconcileRes.json()).toEqual({ expiredCount: 1, failedCount: 0 });
    expect(h.bookings.get(bk2)?.status).toBe('EXPIRED');
    expect(h.bookings.get(bk3)?.status).toBe('PENDING_PAYMENT');

    const missingExpire = await h.app.inject({
      method: 'POST',
      url: '/internal/bookings/bk-unknown/expire',
    });
    expect(missingExpire.statusCode).toBe(404);
  });

  it('masks passportNumber and omits passportCiphertext in GET /api/v1/bookings/:id response', async () => {
    const h = createHarness();
    appsToClose.push(h.app);

    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-get-1' },
      payload: {
        offerId: 'off-combo-1',
        guest: makeGuestPayload({ passportNumber: 'VN12345678' }),
      },
    });
    const { bookingId } = createRes.json();

    const getRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/bookings/${bookingId}`,
    });
    expect(getRes.statusCode).toBe(200);
    const body = getRes.json();
    expect(body.bookingId).toBe(bookingId);
    expect(body.status).toBe('PENDING_PAYMENT');
    expect(body.guest).toEqual({
      fullName: 'Nguyen Van A',
      email: 'nguyenvana@example.com',
      passportMasked: '***5678',
    });
    expect(JSON.stringify(body)).not.toContain('VN12345678');
    expect(JSON.stringify(body)).not.toContain('passportCiphertext');
    expect(JSON.stringify(body)).not.toContain('enc:');

    const missing = await h.app.inject({
      method: 'GET',
      url: '/api/v1/bookings/bk-missing',
    });
    expect(missing.statusCode).toBe(404);
  });

  it('refreshes cached supplier key once on 401 and cleans up local expiry timers on close', async () => {
    let hotelAttempts = 0;
    const h = createHarness({
      holdTtlSeconds: 0.08,
      enableLocalExpiryTimer: true,
      secrets: {
        [HOTEL_SECRET_NAME]: 'stale-key',
        [FLIGHT_SECRET_NAME]: 'flight-key-v1',
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const key = getHeader(init, 'X-Supplier-Key');
        if (url === `${BASE_URL}/hotels/hold`) {
          hotelAttempts += 1;
          if (key === 'stale-key') {
            return jsonResponse({ error: 'Unauthorized' }, 401);
          }
          return jsonResponse({ holdId: 'htl-hold-rot', status: 'HELD', supplierRef: 'HTL-ROT', expiresAt: new Date(BASE_NOW + 900_000).toISOString() }, 201);
        }
        if (url === `${BASE_URL}/flights/hold`) {
          return jsonResponse({ holdId: 'flt-hold-rot', status: 'HELD', supplierRef: 'FLT-ROT', expiresAt: new Date(BASE_NOW + 900_000).toISOString() }, 201);
        }
        return jsonResponse({ status: 'CANCELLED', supplierRef: 'REF' });
      },
    });
    appsToClose.push(h.app);

    h.secrets.invalidate.mockImplementation((name: string) => {
      if (name === HOTEL_SECRET_NAME) {
        h.secretMap.set(HOTEL_SECRET_NAME, 'rotated-key');
      }
    });

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const res1 = await h.app.inject({
        method: 'POST',
        url: '/api/v1/bookings',
        headers: { 'Idempotency-Key': 'idem-rot-timer-1' },
        payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
      });
      expect(res1.statusCode).toBe(201);
      const bk1 = res1.json().bookingId;
      expect(hotelAttempts).toBe(2);
      expect(h.secrets.invalidate).toHaveBeenCalledWith(HOTEL_SECRET_NAME);

      // Let the first booking's local fallback timer fire naturally.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(h.bookings.get(bk1)?.status).toBe('EXPIRED');
      expect(h.publishedEvents).toHaveLength(1);
      expect(h.publishedEvents[0]?.eventType).toBe('booking.cancelled');

      // Create a second booking and close the app before its timer fires.
      const res2 = await h.app.inject({
        method: 'POST',
        url: '/api/v1/bookings',
        headers: { 'Idempotency-Key': 'idem-rot-timer-2' },
        payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
      });
      expect(res2.statusCode).toBe(201);
      const bk2 = res2.json().bookingId;

      clearTimeoutSpy.mockClear();
      await h.app.close();
      expect(clearTimeoutSpy).toHaveBeenCalled();

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(h.bookings.get(bk2)?.status).toBe('PENDING_PAYMENT');
      expect(h.publishedEvents).toHaveLength(1);
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });

  it('persists simulateFailure on PENDING_PAYMENT booking, deduplicates concurrent requests, and propagates W3C traceparent', async () => {
    const h = createHarness();
    appsToClose.push(h.app);

    const simRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-sim-fail' },
      payload: {
        offerId: 'off-combo-1',
        guest: makeGuestPayload(),
        simulateFailure: true,
      },
    });
    expect(simRes.statusCode).toBe(201);
    const simBooking = simRes.json();
    expect(simBooking.status).toBe('PENDING_PAYMENT');
    expect(h.bookings.get(simBooking.bookingId)?.simulateFailure).toBe(true);
    expect(h.calls.map((c) => c.url)).toEqual([
      `${BASE_URL}/hotels/hold`,
      `${BASE_URL}/flights/hold`,
    ]);

    // Concurrent requests with the same Idempotency-Key execute KMS/holds only once.
    h.calls.length = 0;
    h.kms.encryptPii.mockClear();
    const [r1, r2] = await Promise.all([
      h.app.inject({
        method: 'POST',
        url: '/api/v1/bookings',
        headers: { 'Idempotency-Key': 'idem-concurrent' },
        payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
      }),
      h.app.inject({
        method: 'POST',
        url: '/api/v1/bookings',
        headers: { 'Idempotency-Key': 'idem-concurrent' },
        payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
      }),
    ]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([200, 201]);
    expect(r1.json().bookingId).toBe(r2.json().bookingId);
    expect(h.kms.encryptPii).toHaveBeenCalledTimes(1);
    expect(h.calls.map((c) => c.url)).toEqual([
      `${BASE_URL}/hotels/hold`,
      `${BASE_URL}/flights/hold`,
    ]);

    // Valid W3C traceparent header is propagated onto BookingEvent when no OTel span is active.
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const payRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${r1.json().bookingId}/pay`,
      headers: { traceparent },
    });
    expect(payRes.statusCode).toBe(200);
    expect(h.publishedEvents).toHaveLength(1);
    expect(h.publishedEvents[0]?.traceparent).toBe(traceparent);
  });

  it('cancels acquired supplier holds when saveBookingWithIdempotency throws', async () => {
    const h = createHarness();
    appsToClose.push(h.app);

    const origSave = h.store.saveBookingWithIdempotency.bind(h.store);
    const saveSpy = vi
      .spyOn(h.store, 'saveBookingWithIdempotency')
      .mockRejectedValueOnce(new Error('firestore unavailable'));

    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-save-throw' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });

    expect(res.statusCode).toBe(500);
    expect(h.calls.map((c) => c.url)).toEqual([
      `${BASE_URL}/hotels/hold`,
      `${BASE_URL}/flights/hold`,
      `${BASE_URL}/hotels/cancel`,
      `${BASE_URL}/flights/cancel`,
    ]);
    expect(h.bookings.size).toBe(0);
    expect(h.tasks.enqueueBookingExpiry).not.toHaveBeenCalled();

    saveSpy.mockImplementation(origSave);
  });

  it('persists hotelConfirmRef on partial confirm failure so /pay retry skips already-confirmed hotel leg', async () => {
    let flightConfirmAttempts = 0;
    const h = createHarness({
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const body =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (url === `${BASE_URL}/hotels/hold`) {
          return jsonResponse({ holdId: 'htl-hold-p1', status: 'HELD', supplierRef: 'HTL-P1', expiresAt: new Date(BASE_NOW + 900_000).toISOString() }, 201);
        }
        if (url === `${BASE_URL}/flights/hold`) {
          return jsonResponse({ holdId: 'flt-hold-p1', status: 'HELD', supplierRef: 'FLT-P1', expiresAt: new Date(BASE_NOW + 900_000).toISOString() }, 201);
        }
        if (url === `${BASE_URL}/hotels/confirm`) {
          h.calls.push({ url, method: 'POST', body });
          return jsonResponse({ holdId: body.holdId, status: 'CONFIRMED', supplierRef: 'HTL-CONF-P1' });
        }
        if (url === `${BASE_URL}/flights/confirm`) {
          h.calls.push({ url, method: 'POST', body });
          flightConfirmAttempts += 1;
          if (flightConfirmAttempts === 1) {
            return jsonResponse({ error: 'temporary flight outage' }, 503);
          }
          return jsonResponse({ holdId: body.holdId, status: 'CONFIRMED', supplierRef: 'FLT-CONF-P1' });
        }
        return jsonResponse({}, 404);
      },
    });
    appsToClose.push(h.app);

    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-partial-confirm' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const { bookingId } = createRes.json();

    const payFail = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${bookingId}/pay`,
    });
    expect(payFail.statusCode).toBe(502);
    expect(h.bookings.get(bookingId)?.status).toBe('PENDING_PAYMENT');
    expect(h.bookings.get(bookingId)?.supplierHolds.hotelConfirmRef).toBe('HTL-CONF-P1');
    expect(h.bookings.get(bookingId)?.supplierHolds.flightConfirmRef).toBeUndefined();
    expect(h.publishedEvents).toHaveLength(0);

    // Retry /pay: must NOT re-call /hotels/confirm, only /flights/confirm.
    h.calls.length = 0;
    const payRetry = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${bookingId}/pay`,
    });
    expect(payRetry.statusCode).toBe(200);
    expect(payRetry.json()).toEqual({
      bookingId,
      status: 'CONFIRMED',
      supplierHolds: {
        hotelHoldId: 'htl-hold-p1',
        flightHoldId: 'flt-hold-p1',
        hotelConfirmRef: 'HTL-CONF-P1',
        flightConfirmRef: 'FLT-CONF-P1',
      },
    });
    expect(h.calls.map((c) => c.url)).toEqual([`${BASE_URL}/flights/confirm`]);
    expect(h.publishedEvents).toHaveLength(1);
    expect(h.publishedEvents[0]?.eventType).toBe('booking.confirmed');
  });

  it('prevents cross-replica CONFIRMED/EXPIRED races via atomic transitionBookingStatus and preserves CONFIRMED if publish fails', async () => {
    const h = createHarness();
    appsToClose.push(h.app);

    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-atomic-race' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const { bookingId } = createRes.json();

    // Simulate another replica marking the booking CONFIRMED right before /expire commits.
    const origTransition = h.store.transitionBookingStatus.bind(h.store);
    const expireRaceSpy = vi
      .spyOn(h.store, 'transitionBookingStatus')
      .mockImplementationOnce(async (id, _expected, _updated) => {
        const current = h.bookings.get(id)!;
        const confirmedByPeer: BookingRecord = {
          ...current,
          status: 'CONFIRMED',
          supplierHolds: {
            ...current.supplierHolds,
            hotelConfirmRef: 'HTL-PEER',
            flightConfirmRef: 'FLT-PEER',
          },
        };
        h.bookings.set(id, confirmedByPeer);
        return { transitioned: false, booking: structuredClone(confirmedByPeer) };
      });

    h.calls.length = 0;
    const expireRes = await h.app.inject({
      method: 'POST',
      url: `/internal/bookings/${bookingId}/expire`,
    });
    expect(expireRes.statusCode).toBe(200);
    expect(expireRes.json()).toEqual({
      bookingId,
      status: 'CONFIRMED',
      expired: false,
    });
    expect(h.bookings.get(bookingId)?.status).toBe('CONFIRMED');
    expect(h.calls).toHaveLength(0);
    expect(h.publishedEvents).toHaveLength(0);
    expireRaceSpy.mockImplementation(origTransition);

    // Simulate /pay losing atomic transition to EXPIRED from another replica.
    const createRes2 = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-atomic-pay-lose' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const bk2 = createRes2.json().bookingId;

    const payRaceSpy = vi
      .spyOn(h.store, 'transitionBookingStatus')
      .mockImplementation(async (id, expected, updated) => {
        if (updated.status === 'CONFIRMED') {
          const current = h.bookings.get(id)!;
          const expiredByPeer: BookingRecord = { ...current, status: 'EXPIRED' };
          h.bookings.set(id, expiredByPeer);
          return { transitioned: false, booking: structuredClone(expiredByPeer) };
        }
        return origTransition(id, expected, updated);
      });

    const payLoseRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${bk2}/pay`,
    });
    expect(payLoseRes.statusCode).toBe(409);
    expect(payLoseRes.json().status).toBe('EXPIRED');
    expect(h.bookings.get(bk2)?.status).toBe('EXPIRED');
    expect(h.publishedEvents).toHaveLength(0);
    payRaceSpy.mockImplementation(origTransition);

    // Simulate Pub/Sub publish failure after atomic transition to CONFIRMED: returns 502 without rolling back.
    const createRes3 = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-pub-fail' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const bk3 = createRes3.json().bookingId;
    h.pubsub.publishBookingEvent.mockRejectedValueOnce(new Error('pubsub down'));

    const payPubFail = await h.app.inject({
      method: 'POST',
      url: `/api/v1/bookings/${bk3}/pay`,
    });
    expect(payPubFail.statusCode).toBe(502);
    expect(payPubFail.json().status).toBe('CONFIRMED');
    expect(h.bookings.get(bk3)?.status).toBe('CONFIRMED');
  });

  it('continues /internal/reconcile sweep when expiring the first overdue booking throws', async () => {
    const h = createHarness({ holdTtlSeconds: 60 });
    appsToClose.push(h.app);

    const res1 = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-rec-err-1' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const bk1 = res1.json().bookingId;

    const res2 = await h.app.inject({
      method: 'POST',
      url: '/api/v1/bookings',
      headers: { 'Idempotency-Key': 'idem-rec-err-2' },
      payload: { offerId: 'off-combo-1', guest: makeGuestPayload() },
    });
    const bk2 = res2.json().bookingId;

    h.advanceTimeMs(90_000);

    const origTransition = h.store.transitionBookingStatus.bind(h.store);
    const failFirstSpy = vi
      .spyOn(h.store, 'transitionBookingStatus')
      .mockImplementation(async (id, expected, updated) => {
        if (id === bk1) {
          throw new Error('transient firestore error on first booking');
        }
        return origTransition(id, expected, updated);
      });

    const reconcileRes = await h.app.inject({
      method: 'POST',
      url: '/internal/reconcile',
    });
    expect(reconcileRes.statusCode).toBe(200);
    expect(reconcileRes.json()).toEqual({ expiredCount: 1, failedCount: 1 });
    expect(h.bookings.get(bk1)?.status).toBe('PENDING_PAYMENT');
    expect(h.bookings.get(bk2)?.status).toBe('EXPIRED');

    failFirstSpy.mockRestore();
  });
});
