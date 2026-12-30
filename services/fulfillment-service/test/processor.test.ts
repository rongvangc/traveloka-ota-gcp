import { propagation } from '@opentelemetry/api';
import { Registry } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';
import type { BookingEvent, BookingRecord, VoucherMetadata } from '@ota/shared';
import {
  createFulfillmentProcessor,
  type FulfillmentBookingStore,
  type FulfillmentLogger,
  type MarkFulfilledResult,
} from '../src/processor';

const FIXED_NOW = new Date('2026-12-30T09:15:00.000Z');
const FIXED_NOW_ISO = FIXED_NOW.toISOString();
const SAMPLE_TRACEPARENT =
  '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

function makeBooking(overrides: Partial<BookingRecord> = {}): BookingRecord {
  return {
    bookingId: 'bk-1001',
    idempotencyKey: 'idem-1001',
    offerId: 'offer-9001',
    type: 'combo',
    status: 'CONFIRMED',
    guest: {
      fullName: 'Nguyen Van A',
      email: 'a.nguyen@example.com',
      passportCiphertext: 'kms:ciphertext:secret-passport',
      passportMasked: '****6789',
    },
    totalPriceVnd: 4_500_000,
    supplierHolds: {
      hotelHoldId: 'htl-hold-1',
      flightHoldId: 'flt-hold-1',
      hotelConfirmRef: 'HTL-CONF-1',
      flightConfirmRef: 'FLT-CONF-1',
    },
    createdAt: '2026-12-30T09:00:00.000Z',
    updatedAt: '2026-12-30T09:05:00.000Z',
    expiresAt: '2026-12-30T09:30:00.000Z',
    ...overrides,
  };
}

function makeEvent(overrides: Partial<BookingEvent> = {}): BookingEvent {
  return {
    eventId: 'evt-1001',
    eventType: 'booking.confirmed',
    bookingId: 'bk-1001',
    bookingType: 'combo',
    occurredAt: '2026-12-30T09:05:00.000Z',
    ...overrides,
  };
}

function createHarness(initialBookings: BookingRecord[] = []) {
  const bookings = new Map<string, BookingRecord>(
    initialBookings.map((b) => [b.bookingId, structuredClone(b)]),
  );
  const registry = new Registry();

  const bookingStore: FulfillmentBookingStore = {
    getBooking: vi.fn(async (bookingId: string) => {
      const found = bookings.get(bookingId);
      return found ? structuredClone(found) : null;
    }),
    markFulfilled: vi.fn(
      async (
        bookingId: string,
        voucher: VoucherMetadata,
        updatedAt: string,
      ): Promise<MarkFulfilledResult> => {
        const existing = bookings.get(bookingId);
        if (!existing) {
          return { transitioned: false, reason: 'not_found' };
        }
        if (existing.status === 'FULFILLED') {
          return { transitioned: false, reason: 'already_fulfilled' };
        }
        if (existing.status !== 'CONFIRMED') {
          return { transitioned: false, reason: 'invalid_status' };
        }
        bookings.set(bookingId, {
          ...existing,
          status: 'FULFILLED',
          voucher,
          updatedAt,
        });
        return { transitioned: true };
      },
    ),
  };

  const kms = {
    signDigest: vi.fn(async (_data: string | Buffer) => 'kms-sig-base64-abc'),
  };

  const storage = {
    uploadVoucher: vi.fn(
      async (objectPath: string, _content: string | Buffer, _contentType: string) =>
        `gs://ota-vouchers-local/${objectPath}`,
    ),
    createSignedUrl: vi.fn(
      async (objectPath: string, _expiresInSeconds?: number) =>
        `http://localhost:4588/ota-vouchers-local/${objectPath}?X-Goog-Signature=deadbeef`,
    ),
  };

  const auditLog = {
    writeBookingAudit: vi.fn(async (_entry: Record<string, unknown>) => {}),
  };

  const logger: FulfillmentLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const processor = createFulfillmentProcessor({
    bookingStore,
    kms,
    storage,
    auditLog,
    registry,
    logger,
    now: () => FIXED_NOW,
  });

  async function getOutcomeCount(outcome: string): Promise<number> {
    const metric = await registry.getSingleMetricAsString(
      'ota_fulfillment_messages_total',
    );
    const match = metric.match(
      new RegExp(`ota_fulfillment_messages_total\\{outcome="${outcome}"\\}\\s+([0-9.]+)`),
    );
    return match ? Number(match[1]) : 0;
  }

  return {
    bookings,
    registry,
    bookingStore,
    kms,
    storage,
    auditLog,
    logger,
    processor,
    getOutcomeCount,
  };
}

function makeMessage(
  data: string | Buffer,
  attributes: Record<string, string> = {},
) {
  return {
    data: typeof data === 'string' ? Buffer.from(data, 'utf8') : data,
    attributes,
    ack: vi.fn(),
    nack: vi.fn(),
  };
}

describe('fulfillment processor', () => {
  it('processes booking.confirmed: signs voucher with KMS, uploads JSON+TXT to GCS, generates signed URL, updates Firestore to FULFILLED, writes Cloud Logging audit, and acks', async () => {
    const booking = makeBooking();
    const h = createHarness([booking]);
    const event = makeEvent();
    const msg = makeMessage(JSON.stringify(event), {
      traceparent: SAMPLE_TRACEPARENT,
    });
    const extractSpy = vi.spyOn(propagation, 'extract');

    await h.processor.handleMessage(msg);

    expect(extractSpy).toHaveBeenCalledWith(expect.anything(), {
      traceparent: SAMPLE_TRACEPARENT,
    });
    extractSpy.mockRestore();

    const expectedPayload = {
      bookingId: booking.bookingId,
      offerId: booking.offerId,
      type: booking.type,
      guestName: booking.guest.fullName,
      guestEmail: booking.guest.email,
      passportMasked: booking.guest.passportMasked,
      supplierHolds: booking.supplierHolds,
      totalPriceVnd: booking.totalPriceVnd,
      issuedAt: FIXED_NOW_ISO,
    };
    const expectedJson = JSON.stringify(expectedPayload);

    expect(h.kms.signDigest).toHaveBeenCalledTimes(1);
    expect(h.kms.signDigest).toHaveBeenCalledWith(expectedJson);

    expect(h.storage.uploadVoucher).toHaveBeenCalledTimes(2);
    expect(h.storage.uploadVoucher).toHaveBeenCalledWith(
      'vouchers/bk-1001.json',
      expectedJson,
      'application/json',
    );
    expect(h.storage.uploadVoucher).toHaveBeenCalledWith(
      'vouchers/bk-1001.txt',
      expect.stringContaining('bk-1001'),
      'text/plain; charset=utf-8',
    );
    const txtCall = h.storage.uploadVoucher.mock.calls.find(
      ([path]) => path === 'vouchers/bk-1001.txt',
    );
    expect(String(txtCall?.[1])).toContain('Nguyen Van A');
    expect(String(txtCall?.[1])).toContain('kms-sig-base64-abc');
    expect(String(txtCall?.[1])).not.toContain('kms:ciphertext:secret-passport');

    expect(h.storage.createSignedUrl).toHaveBeenCalledTimes(1);
    expect(h.storage.createSignedUrl).toHaveBeenCalledWith(
      'vouchers/bk-1001.json',
      3600,
    );

    const expectedVoucher: VoucherMetadata = {
      objectPath: 'vouchers/bk-1001.json',
      textObjectPath: 'vouchers/bk-1001.txt',
      signature: 'kms-sig-base64-abc',
      signedUrl:
        'http://localhost:4588/ota-vouchers-local/vouchers/bk-1001.json?X-Goog-Signature=deadbeef',
      issuedAt: FIXED_NOW_ISO,
    };

    expect(h.bookingStore.markFulfilled).toHaveBeenCalledWith(
      'bk-1001',
      expectedVoucher,
      FIXED_NOW_ISO,
    );
    expect(h.bookings.get('bk-1001')?.status).toBe('FULFILLED');
    expect(h.bookings.get('bk-1001')?.voucher).toEqual(expectedVoucher);

    expect(h.auditLog.writeBookingAudit).toHaveBeenCalledTimes(1);
    expect(h.auditLog.writeBookingAudit).toHaveBeenCalledWith({
      event: 'VOUCHER_ISSUED',
      bookingId: 'bk-1001',
      bookingType: 'combo',
      objectPath: 'vouchers/bk-1001.json',
      signature: 'kms-sig-base64-abc',
      issuedAt: FIXED_NOW_ISO,
    });
    expect(h.auditLog.writeBookingAudit.mock.invocationCallOrder[0]).toBeLessThan(
      h.bookingStore.markFulfilled.mock.invocationCallOrder[0]!,
    );

    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.nack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('fulfilled')).toBe(1);
  });

  it('handles redelivered booking.confirmed for already-FULFILLED booking idempotently without overwriting GCS or double-logging', async () => {
    const existingVoucher: VoucherMetadata = {
      objectPath: 'vouchers/bk-1001.json',
      textObjectPath: 'vouchers/bk-1001.txt',
      signature: 'existing-sig',
      signedUrl: 'http://localhost:4588/existing-url',
      issuedAt: '2026-12-30T09:10:00.000Z',
    };
    const h = createHarness([
      makeBooking({ status: 'FULFILLED', voucher: existingVoucher }),
    ]);
    const msg = makeMessage(JSON.stringify(makeEvent()));

    await h.processor.handleMessage(msg);

    expect(h.kms.signDigest).not.toHaveBeenCalled();
    expect(h.storage.uploadVoucher).not.toHaveBeenCalled();
    expect(h.storage.createSignedUrl).not.toHaveBeenCalled();
    expect(h.bookingStore.markFulfilled).not.toHaveBeenCalled();
    expect(h.auditLog.writeBookingAudit).not.toHaveBeenCalled();

    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.nack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('duplicate_skipped')).toBe(1);
  });

  it('nacks message when simulateFailure is true so Pub/Sub redelivers toward DLQ', async () => {
    const h = createHarness([makeBooking({ simulateFailure: true })]);
    const msg = makeMessage(JSON.stringify(makeEvent()));

    await h.processor.handleMessage(msg);

    expect(h.kms.signDigest).not.toHaveBeenCalled();
    expect(h.storage.uploadVoucher).not.toHaveBeenCalled();
    expect(h.bookingStore.markFulfilled).not.toHaveBeenCalled();
    expect(h.auditLog.writeBookingAudit).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalled();

    expect(msg.nack).toHaveBeenCalledTimes(1);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('nacked_dlq')).toBe(1);
  });

  it('nacks corrupt non-JSON or schema-invalid Pub/Sub payload cleanly without throwing unhandled exception', async () => {
    const h = createHarness([makeBooking()]);
    const corruptMsg = makeMessage('{not valid json');
    const invalidSchemaMsg = makeMessage(
      JSON.stringify({
        eventId: 'evt-bad',
        eventType: 'booking.unknown',
        bookingId: '',
      }),
    );

    await expect(h.processor.handleMessage(corruptMsg)).resolves.toBeUndefined();
    await expect(
      h.processor.handleMessage(invalidSchemaMsg),
    ).resolves.toBeUndefined();

    expect(corruptMsg.nack).toHaveBeenCalledTimes(1);
    expect(corruptMsg.ack).not.toHaveBeenCalled();
    expect(invalidSchemaMsg.nack).toHaveBeenCalledTimes(1);
    expect(invalidSchemaMsg.ack).not.toHaveBeenCalled();
    expect(h.bookingStore.getBooking).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalledTimes(2);
    expect(await h.getOutcomeCount('nacked_dlq')).toBe(2);
  });

  it('acks booking.cancelled cleanly without generating a voucher', async () => {
    const h = createHarness([makeBooking()]);
    const msg = makeMessage(
      JSON.stringify(
        makeEvent({
          eventType: 'booking.cancelled',
          traceparent: SAMPLE_TRACEPARENT,
        }),
      ),
    );
    const extractSpy = vi.spyOn(propagation, 'extract');

    await h.processor.handleMessage(msg);

    expect(extractSpy).toHaveBeenCalledWith(expect.anything(), {
      traceparent: SAMPLE_TRACEPARENT,
    });
    extractSpy.mockRestore();

    expect(h.bookingStore.getBooking).not.toHaveBeenCalled();
    expect(h.kms.signDigest).not.toHaveBeenCalled();
    expect(h.storage.uploadVoucher).not.toHaveBeenCalled();
    expect(h.bookingStore.markFulfilled).not.toHaveBeenCalled();
    expect(h.auditLog.writeBookingAudit).toHaveBeenCalledTimes(1);
    expect(h.auditLog.writeBookingAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'booking.cancelled',
        bookingId: 'bk-1001',
      }),
    );

    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.nack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('ignored_event')).toBe(1);
  });

  it('nacks message when referenced booking record is missing', async () => {
    const h = createHarness([]);
    const msg = makeMessage(JSON.stringify(makeEvent()));

    await h.processor.handleMessage(msg);

    expect(h.kms.signDigest).not.toHaveBeenCalled();
    expect(h.storage.uploadVoucher).not.toHaveBeenCalled();
    expect(h.logger.error).toHaveBeenCalled();
    expect(msg.nack).toHaveBeenCalledTimes(1);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('nacked_dlq')).toBe(1);
  });

  it('ignores and acks booking.confirmed when booking is not in CONFIRMED status (e.g. EXPIRED)', async () => {
    const h = createHarness([makeBooking({ status: 'EXPIRED' })]);
    const msg = makeMessage(JSON.stringify(makeEvent()));

    await h.processor.handleMessage(msg);

    expect(h.kms.signDigest).not.toHaveBeenCalled();
    expect(h.storage.uploadVoucher).not.toHaveBeenCalled();
    expect(h.storage.createSignedUrl).not.toHaveBeenCalled();
    expect(h.auditLog.writeBookingAudit).not.toHaveBeenCalled();
    expect(h.bookingStore.markFulfilled).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalled();
    expect(h.bookings.get('bk-1001')?.status).toBe('EXPIRED');

    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.nack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('ignored_event')).toBe(1);
  });

  it('nacks before calling markFulfilled when writeBookingAudit fails transiently', async () => {
    const h = createHarness([makeBooking()]);
    h.auditLog.writeBookingAudit.mockRejectedValueOnce(
      new Error('cloud logging temporarily unavailable'),
    );
    const msg = makeMessage(JSON.stringify(makeEvent()));

    await h.processor.handleMessage(msg);

    expect(h.auditLog.writeBookingAudit).toHaveBeenCalledTimes(1);
    expect(h.bookingStore.markFulfilled).not.toHaveBeenCalled();
    expect(h.bookings.get('bk-1001')?.status).toBe('CONFIRMED');
    expect(h.logger.error).toHaveBeenCalled();

    expect(msg.nack).toHaveBeenCalledTimes(1);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('nacked_dlq')).toBe(1);
  });

  it('acks cleanly as duplicate_skipped when markFulfilled loses the transaction race', async () => {
    const h = createHarness([makeBooking()]);
    vi.mocked(h.bookingStore.markFulfilled).mockResolvedValueOnce({
      transitioned: false,
      reason: 'already_fulfilled',
    });
    const msg = makeMessage(JSON.stringify(makeEvent()));

    await h.processor.handleMessage(msg);

    expect(h.bookingStore.markFulfilled).toHaveBeenCalledTimes(1);
    expect(h.logger.info).toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.nack).not.toHaveBeenCalled();
    expect(await h.getOutcomeCount('duplicate_skipped')).toBe(1);
    expect(await h.getOutcomeCount('fulfilled')).toBe(0);
  });
});
