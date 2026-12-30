import { Registry } from 'prom-client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSuppliersApp } from '../src/app';

const HOTEL_KEY = 'test-hotel-key';
const FLIGHT_KEY = 'test-flight-key';

describe('mock-suppliers service', () => {
  const apps: Array<ReturnType<typeof buildSuppliersApp>> = [];

  function createApp() {
    const app = buildSuppliersApp({
      hotelSupplierKey: HOTEL_KEY,
      flightSupplierKey: FLIGHT_KEY,
      registry: new Registry(),
    });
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

  it('rejects search with missing or wrong X-Supplier-Key (401)', async () => {
    const app = createApp();

    const missingHotel = await app.inject({
      method: 'GET',
      url: '/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
    });
    expect(missingHotel.statusCode).toBe(401);

    const wrongHotel = await app.inject({
      method: 'GET',
      url: '/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': FLIGHT_KEY },
    });
    expect(wrongHotel.statusCode).toBe(401);

    const missingFlight = await app.inject({
      method: 'GET',
      url: '/flights/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
    });
    expect(missingFlight.statusCode).toBe(401);

    const wrongFlight = await app.inject({
      method: 'GET',
      url: '/flights/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': 'wrong-key' },
    });
    expect(wrongFlight.statusCode).toBe(401);
  });

  it('returns hotel and flight search results for valid destination and keys (200)', async () => {
    const app = createApp();

    for (const destination of ['DAD', 'SGN', 'HAN', 'BKK', 'SIN']) {
      const hotelRes = await app.inject({
        method: 'GET',
        url: `/hotels/search?destination=${destination.toLowerCase()}&checkIn=2026-06-01&checkOut=2026-06-03`,
        headers: { 'x-supplier-key': HOTEL_KEY },
      });
      expect(hotelRes.statusCode).toBe(200);
      const hotelBody = hotelRes.json() as {
        supplier: string;
        items: Array<{
          id: string;
          name: string;
          destination: string;
          pricePerNightVnd: number;
          currency: string;
          availableRooms: number;
        }>;
      };
      expect(hotelBody.supplier).toBe('hotel');
      expect(hotelBody.items.length).toBeGreaterThan(0);
      for (const item of hotelBody.items) {
        expect(item.destination).toBe(destination);
        expect(item.currency).toBe('VND');
        expect(item.pricePerNightVnd).toBeGreaterThan(0);
        expect(item.availableRooms).toBeGreaterThan(0);
      }

      const flightRes = await app.inject({
        method: 'GET',
        url: `/flights/search?destination=${destination}&checkIn=2026-06-01&checkOut=2026-06-03`,
        headers: { 'x-supplier-key': FLIGHT_KEY },
      });
      expect(flightRes.statusCode).toBe(200);
      const flightBody = flightRes.json() as {
        supplier: string;
        items: Array<{
          id: string;
          airline: string;
          flightNumber: string;
          destination: string;
          departDate: string;
          returnDate: string;
          priceVnd: number;
          currency: string;
          seatsAvailable: number;
        }>;
      };
      expect(flightBody.supplier).toBe('flight');
      expect(flightBody.items.length).toBeGreaterThan(0);
      for (const item of flightBody.items) {
        expect(item.destination).toBe(destination);
        expect(item.departDate).toBe('2026-06-01');
        expect(item.returnDate).toBe('2026-06-03');
        expect(item.currency).toBe('VND');
        expect(item.priceVnd).toBeGreaterThan(0);
        expect(item.seatsAvailable).toBeGreaterThan(0);
      }
    }

    const unknownRes = await app.inject({
      method: 'GET',
      url: '/hotels/search?destination=XYZ&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': HOTEL_KEY },
    });
    expect(unknownRes.statusCode).toBe(200);
    expect(unknownRes.json()).toEqual({ supplier: 'hotel', items: [] });
  });

  it('supports hold -> confirm and hold -> cancel lifecycles (plus 404 on unknown holdId)', async () => {
    const app = createApp();

    const hotelSearch = await app.inject({
      method: 'GET',
      url: '/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': HOTEL_KEY },
    });
    const hotelId = (hotelSearch.json() as { items: Array<{ id: string }> }).items[0]!.id;

    // Hotel: hold -> confirm
    const hotelHold = await app.inject({
      method: 'POST',
      url: '/hotels/hold',
      headers: { 'x-supplier-key': HOTEL_KEY },
      payload: {
        itemId: hotelId,
        checkIn: '2026-06-01',
        checkOut: '2026-06-03',
        guestName: 'Nguyen Van A',
      },
    });
    expect(hotelHold.statusCode).toBe(201);
    const hotelHoldBody = hotelHold.json() as {
      holdId: string;
      status: string;
      supplierRef: string;
      expiresAt: string;
    };
    expect(hotelHoldBody.status).toBe('HELD');
    expect(hotelHoldBody.holdId).toBeTruthy();
    expect(hotelHoldBody.supplierRef).toBeTruthy();
    expect(Number.isNaN(Date.parse(hotelHoldBody.expiresAt))).toBe(false);

    const hotelConfirm = await app.inject({
      method: 'POST',
      url: '/hotels/confirm',
      headers: { 'x-supplier-key': HOTEL_KEY },
      payload: { holdId: hotelHoldBody.holdId },
    });
    expect(hotelConfirm.statusCode).toBe(200);
    expect(hotelConfirm.json()).toEqual({
      holdId: hotelHoldBody.holdId,
      status: 'CONFIRMED',
      supplierRef: hotelHoldBody.supplierRef,
    });

    // Hotel: hold -> cancel
    const hotelHold2 = await app.inject({
      method: 'POST',
      url: '/hotels/hold',
      headers: { 'x-supplier-key': HOTEL_KEY },
      payload: {
        itemId: hotelId,
        checkIn: '2026-06-01',
        checkOut: '2026-06-03',
        guestName: 'Tran Thi B',
      },
    });
    const hotelHold2Body = hotelHold2.json() as {
      holdId: string;
      supplierRef: string;
    };
    const hotelCancel = await app.inject({
      method: 'POST',
      url: '/hotels/cancel',
      headers: { 'x-supplier-key': HOTEL_KEY },
      payload: { holdId: hotelHold2Body.holdId },
    });
    expect(hotelCancel.statusCode).toBe(200);
    expect(hotelCancel.json()).toEqual({
      holdId: hotelHold2Body.holdId,
      status: 'CANCELLED',
      supplierRef: hotelHold2Body.supplierRef,
    });

    // Confirming a cancelled hold returns 409
    const confirmAfterCancel = await app.inject({
      method: 'POST',
      url: '/hotels/confirm',
      headers: { 'x-supplier-key': HOTEL_KEY },
      payload: { holdId: hotelHold2Body.holdId },
    });
    expect(confirmAfterCancel.statusCode).toBe(409);

    // Flight: hold -> confirm and hold -> cancel
    const flightSearch = await app.inject({
      method: 'GET',
      url: '/flights/search?destination=SIN&checkIn=2026-07-10&checkOut=2026-07-14',
      headers: { 'x-supplier-key': FLIGHT_KEY },
    });
    const flightId = (flightSearch.json() as { items: Array<{ id: string }> }).items[0]!.id;

    const flightHold = await app.inject({
      method: 'POST',
      url: '/flights/hold',
      headers: { 'x-supplier-key': FLIGHT_KEY },
      payload: {
        itemId: flightId,
        checkIn: '2026-07-10',
        checkOut: '2026-07-14',
        guestName: 'Le Van C',
      },
    });
    expect(flightHold.statusCode).toBe(201);
    const flightHoldBody = flightHold.json() as {
      holdId: string;
      status: string;
      supplierRef: string;
    };
    expect(flightHoldBody.status).toBe('HELD');

    const flightConfirm = await app.inject({
      method: 'POST',
      url: '/flights/confirm',
      headers: { 'x-supplier-key': FLIGHT_KEY },
      payload: { holdId: flightHoldBody.holdId },
    });
    expect(flightConfirm.statusCode).toBe(200);
    expect(flightConfirm.json()).toEqual({
      holdId: flightHoldBody.holdId,
      status: 'CONFIRMED',
      supplierRef: flightHoldBody.supplierRef,
    });

    const flightCancel = await app.inject({
      method: 'POST',
      url: '/flights/cancel',
      headers: { 'x-supplier-key': FLIGHT_KEY },
      payload: { holdId: flightHoldBody.holdId },
    });
    expect(flightCancel.statusCode).toBe(200);
    expect(flightCancel.json()).toEqual({
      holdId: flightHoldBody.holdId,
      status: 'CANCELLED',
      supplierRef: flightHoldBody.supplierRef,
    });

    // Unknown holdId returns 404 across both suppliers
    for (const [url, key] of [
      ['/hotels/confirm', HOTEL_KEY],
      ['/hotels/cancel', HOTEL_KEY],
      ['/flights/confirm', FLIGHT_KEY],
      ['/flights/cancel', FLIGHT_KEY],
    ] as const) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { 'x-supplier-key': key },
        payload: { holdId: 'non-existent-hold-id' },
      });
      expect(res.statusCode).toBe(404);
    }

    // Hold on unknown item returns 404
    const unknownItem = await app.inject({
      method: 'POST',
      url: '/hotels/hold',
      headers: { 'x-supplier-key': HOTEL_KEY },
      payload: {
        itemId: 'unknown-hotel-id',
        checkIn: '2026-06-01',
        checkOut: '2026-06-03',
        guestName: 'Test Guest',
      },
    });
    expect(unknownItem.statusCode).toBe(404);

    // Health, readiness, and metrics endpoints
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.body).toContain('http_requests_total');
  });

  it('enforces fault injection via POST /admin/faults (forceHoldFail returns 503; errorRate=1 returns 503 on search; latencyMs delays response; DELETE /admin/faults resets)', async () => {
    const app = createApp();

    // Initially empty
    const initial = await app.inject({ method: 'GET', url: '/admin/faults' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({});

    // forceHoldFail -> 503 on hold
    const setHoldFail = await app.inject({
      method: 'POST',
      url: '/admin/faults',
      payload: { hotel: { forceHoldFail: true } },
    });
    expect(setHoldFail.statusCode).toBe(200);
    expect(setHoldFail.json()).toEqual({ hotel: { forceHoldFail: true } });

    const failedHold = await app.inject({
      method: 'POST',
      url: '/hotels/hold',
      headers: { 'x-supplier-key': HOTEL_KEY },
      payload: {
        itemId: 'htl-dad-1',
        checkIn: '2026-06-01',
        checkOut: '2026-06-03',
        guestName: 'Chaos Tester',
      },
    });
    expect(failedHold.statusCode).toBe(503);

    // Flight is unaffected while only hotel has faults
    const flightOk = await app.inject({
      method: 'GET',
      url: '/flights/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': FLIGHT_KEY },
    });
    expect(flightOk.statusCode).toBe(200);

    // errorRate=1 -> 503 on search (replaces hotel profile, preserves omitted fields as reset)
    const setErrorRate = await app.inject({
      method: 'POST',
      url: '/admin/faults',
      payload: { hotel: { errorRate: 1 } },
    });
    expect(setErrorRate.statusCode).toBe(200);
    expect(setErrorRate.json()).toEqual({ hotel: { errorRate: 1 } });

    const failedSearch = await app.inject({
      method: 'GET',
      url: '/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': HOTEL_KEY },
    });
    expect(failedSearch.statusCode).toBe(503);

    // Auth check still runs before fault injection (401)
    const unauthDuringFault = await app.inject({
      method: 'GET',
      url: '/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
    });
    expect(unauthDuringFault.statusCode).toBe(401);

    // latencyMs delays response
    const setLatency = await app.inject({
      method: 'POST',
      url: '/admin/faults',
      payload: { flight: { latencyMs: 120 } },
    });
    expect(setLatency.statusCode).toBe(200);
    expect(setLatency.json()).toEqual({
      hotel: { errorRate: 1 },
      flight: { latencyMs: 120 },
    });

    const start = Date.now();
    const delayedSearch = await app.inject({
      method: 'GET',
      url: '/flights/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': FLIGHT_KEY },
    });
    const elapsed = Date.now() - start;
    expect(delayedSearch.statusCode).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(100);

    // GET /admin/faults returns active config
    const active = await app.inject({ method: 'GET', url: '/admin/faults' });
    expect(active.statusCode).toBe(200);
    expect(active.json()).toEqual({
      hotel: { errorRate: 1 },
      flight: { latencyMs: 120 },
    });

    // DELETE /admin/faults resets everything
    const reset = await app.inject({ method: 'DELETE', url: '/admin/faults' });
    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toEqual({});

    const recoveredSearch = await app.inject({
      method: 'GET',
      url: '/hotels/search?destination=DAD&checkIn=2026-06-01&checkOut=2026-06-03',
      headers: { 'x-supplier-key': HOTEL_KEY },
    });
    expect(recoveredSearch.statusCode).toBe(200);

    // POST {} also resets active faults
    await app.inject({
      method: 'POST',
      url: '/admin/faults',
      payload: { hotel: { errorRate: 1 } },
    });
    const resetByEmpty = await app.inject({
      method: 'POST',
      url: '/admin/faults',
      payload: {},
    });
    expect(resetByEmpty.statusCode).toBe(200);
    expect(resetByEmpty.json()).toEqual({});
  });
});
