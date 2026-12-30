import { randomUUID } from 'node:crypto';
import { context, isSpanContextValid, propagation, trace } from '@opentelemetry/api';
import type { FastifyInstance } from 'fastify';
import { Counter, Registry, collectDefaultMetrics } from 'prom-client';
import { z } from 'zod';
import {
  createServiceApp,
  type BookingEvent,
  type BookingRecord,
  type BookingStatus,
  type Firestore,
  type KmsClient,
  type OfferSnapshot,
  type PubSubClient,
  type SecretCacheClient,
  type SupplierHolds,
  type TasksClient,
} from '@ota/shared';
import {
  cancelSupplierHolds,
  confirmSupplierHolds,
  extractOfferItemIds,
  runHoldSaga,
  SupplierSagaClient,
  type SagaLogger,
} from './saga';

const DEFAULT_SUPPLIER_BASE_URL = 'http://localhost:4000';
const DEFAULT_SELF_BASE_URL = 'http://localhost:3002';
const DEFAULT_HOLD_TTL_SECONDS = 120;

export type SaveBookingWithIdempotencyResult =
  | { created: true; booking: BookingRecord }
  | { created: false; existingBookingId: string };

export type TransitionBookingStatusResult =
  | { transitioned: true; booking: BookingRecord }
  | { transitioned: false; booking: BookingRecord | null };

export interface BookingStore {
  getOffer(offerId: string): Promise<OfferSnapshot | null>;
  getBooking(bookingId: string): Promise<BookingRecord | null>;
  getBookingIdByIdempotencyKey(key: string): Promise<string | null>;
  saveBookingWithIdempotency(
    booking: BookingRecord,
  ): Promise<SaveBookingWithIdempotencyResult>;
  saveBooking(booking: BookingRecord): Promise<void>;
  transitionBookingStatus(
    bookingId: string,
    expectedStatus: BookingStatus,
    updatedBooking: BookingRecord,
  ): Promise<TransitionBookingStatusResult>;
  findExpiredPendingBookings(nowIso: string): Promise<BookingRecord[]>;
}

function toFirestoreDocId(key: string): string {
  if (key === '.') {
    return '%2E';
  }
  if (key === '..') {
    return '%2E%2E';
  }
  return encodeURIComponent(key);
}

export function createFirestoreBookingStore(firestore: Firestore): BookingStore {
  return {
    async getOffer(offerId: string): Promise<OfferSnapshot | null> {
      const snap = await firestore.collection('offers').doc(offerId).get();
      if (!snap.exists) {
        return null;
      }
      return snap.data() as OfferSnapshot;
    },

    async getBooking(bookingId: string): Promise<BookingRecord | null> {
      const snap = await firestore.collection('bookings').doc(bookingId).get();
      if (!snap.exists) {
        return null;
      }
      return snap.data() as BookingRecord;
    },

    async getBookingIdByIdempotencyKey(key: string): Promise<string | null> {
      const snap = await firestore
        .collection('idempotency_keys')
        .doc(toFirestoreDocId(key))
        .get();
      if (!snap.exists) {
        return null;
      }
      const data = snap.data() as { bookingId?: unknown } | undefined;
      return typeof data?.bookingId === 'string' && data.bookingId.length > 0
        ? data.bookingId
        : null;
    },

    async saveBookingWithIdempotency(
      booking: BookingRecord,
    ): Promise<SaveBookingWithIdempotencyResult> {
      const keyRef = firestore
        .collection('idempotency_keys')
        .doc(toFirestoreDocId(booking.idempotencyKey));
      const bookingRef = firestore.collection('bookings').doc(booking.bookingId);

      return firestore.runTransaction(async (tx) => {
        const keySnap = await tx.get(keyRef);
        if (keySnap.exists) {
          const data = keySnap.data() as { bookingId?: unknown } | undefined;
          if (typeof data?.bookingId === 'string' && data.bookingId.length > 0) {
            return { created: false as const, existingBookingId: data.bookingId };
          }
        }
        tx.set(bookingRef, booking);
        tx.set(keyRef, {
          bookingId: booking.bookingId,
          createdAt: booking.createdAt,
        });
        return { created: true as const, booking };
      });
    },

    async saveBooking(booking: BookingRecord): Promise<void> {
      await firestore.collection('bookings').doc(booking.bookingId).set(booking);
    },

    async transitionBookingStatus(
      bookingId: string,
      expectedStatus: BookingStatus,
      updatedBooking: BookingRecord,
    ): Promise<TransitionBookingStatusResult> {
      const bookingRef = firestore.collection('bookings').doc(bookingId);
      return firestore.runTransaction(async (tx) => {
        const snap = await tx.get(bookingRef);
        if (!snap.exists) {
          return { transitioned: false as const, booking: null };
        }
        const current = snap.data() as BookingRecord;
        if (current.status !== expectedStatus) {
          return { transitioned: false as const, booking: current };
        }
        tx.set(bookingRef, updatedBooking);
        return { transitioned: true as const, booking: updatedBooking };
      });
    },

    async findExpiredPendingBookings(nowIso: string): Promise<BookingRecord[]> {
      const cutoff = Date.parse(nowIso);
      const snap = await firestore
        .collection('bookings')
        .where('status', '==', 'PENDING_PAYMENT')
        .get();

      const expired: BookingRecord[] = [];
      for (const doc of snap.docs) {
        const record = doc.data() as BookingRecord;
        if (Date.parse(record.expiresAt) <= cutoff) {
          expired.push(record);
        }
      }
      return expired;
    },
  };
}

export interface BookingAppOptions {
  store: BookingStore;
  secrets: Pick<SecretCacheClient, 'getSecret' | 'invalidate'>;
  kms: Pick<KmsClient, 'encryptPii'>;
  pubsub: Pick<PubSubClient, 'publishBookingEvent'>;
  tasks: Pick<TasksClient, 'enqueueBookingExpiry'>;
  supplierBaseUrl?: string;
  selfBaseUrl?: string;
  fetchImpl?: typeof fetch;
  supplierTimeoutMs?: number;
  registry?: Registry;
  holdTtlSeconds?: number;
  enableLocalExpiryTimer?: boolean;
  readinessCheck?: () => Promise<boolean>;
  now?: () => number;
}

const createBookingBodySchema = z.object({
  offerId: z.string().trim().min(1),
  guest: z.object({
    fullName: z.string().trim().min(1),
    email: z.string().trim().email(),
    passportNumber: z.string().trim().min(1),
  }),
  simulateFailure: z.boolean().optional(),
});

interface BookingMetrics {
  bookingsTotal: Counter<'status' | 'type'>;
  sagaCompensationsTotal: Counter<'outcome'>;
}

function getOrCreateBookingMetrics(registry: Registry): BookingMetrics {
  const existingBookings = registry.getSingleMetric('ota_bookings_total');
  const bookingsTotal =
    existingBookings instanceof Counter
      ? (existingBookings as Counter<'status' | 'type'>)
      : new Counter({
          name: 'ota_bookings_total',
          help: 'Total bookings created or transitioned by status and type',
          labelNames: ['status', 'type'] as const,
          registers: [registry],
        });

  const existingCompensations = registry.getSingleMetric(
    'ota_saga_compensations_total',
  );
  const sagaCompensationsTotal =
    existingCompensations instanceof Counter
      ? (existingCompensations as Counter<'outcome'>)
      : new Counter({
          name: 'ota_saga_compensations_total',
          help: 'Total mini-Saga compensation attempts by outcome',
          labelNames: ['outcome'] as const,
          registers: [registry],
        });

  return { bookingsTotal, sagaCompensationsTotal };
}

function maskPassport(passportNumber: string): string {
  const trimmed = passportNumber.trim();
  if (trimmed.length <= 4) {
    return '***';
  }
  return `***${trimmed.slice(-4)}`;
}

function sanitizeBooking(booking: BookingRecord) {
  return {
    bookingId: booking.bookingId,
    offerId: booking.offerId,
    type: booking.type,
    status: booking.status,
    guest: {
      fullName: booking.guest.fullName,
      email: booking.guest.email,
      passportMasked: booking.guest.passportMasked,
    },
    totalPriceVnd: booking.totalPriceVnd,
    supplierHolds: booking.supplierHolds,
    ...(booking.voucher !== undefined ? { voucher: booking.voucher } : {}),
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt,
    expiresAt: booking.expiresAt,
  };
}

const W3C_TRACEPARENT_RE =
  /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

function getActiveTraceparent(fallbackHeader?: unknown): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  if (typeof carrier.traceparent === 'string' && carrier.traceparent.length > 0) {
    return carrier.traceparent;
  }
  const spanContext = trace.getSpan(context.active())?.spanContext();
  if (spanContext && isSpanContextValid(spanContext)) {
    const flags = spanContext.traceFlags.toString(16).padStart(2, '0');
    return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
  }
  if (typeof fallbackHeader === 'string') {
    const trimmed = fallbackHeader.trim().toLowerCase();
    const match = W3C_TRACEPARENT_RE.exec(trimmed);
    if (
      match &&
      match[1] !== '0'.repeat(32) &&
      match[2] !== '0'.repeat(16)
    ) {
      return trimmed;
    }
  }
  return undefined;
}

function buildBookingEvent(
  eventType: BookingEvent['eventType'],
  booking: BookingRecord,
  occurredAt: string,
  fallbackTraceparent?: unknown,
): BookingEvent {
  const traceparent = getActiveTraceparent(fallbackTraceparent);
  return {
    eventId: `evt-${randomUUID()}`,
    eventType,
    bookingId: booking.bookingId,
    bookingType: booking.type,
    occurredAt,
    ...(traceparent ? { traceparent } : {}),
  };
}

async function withLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const tail = previous.then(() => current);
  locks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  }
}

export function buildBookingApp(opts: BookingAppOptions): FastifyInstance {
  const registry = opts.registry ?? new Registry();
  if (!opts.registry) {
    registry.setDefaultLabels({ service: 'booking-service' });
    collectDefaultMetrics({ register: registry });
  }

  const metrics = getOrCreateBookingMetrics(registry);
  const now = opts.now ?? (() => Date.now());
  const holdTtlSeconds = opts.holdTtlSeconds ?? DEFAULT_HOLD_TTL_SECONDS;
  const enableLocalExpiryTimer = opts.enableLocalExpiryTimer ?? false;
  const selfBaseUrl = (opts.selfBaseUrl ?? DEFAULT_SELF_BASE_URL).replace(/\/+$/, '');

  const app = createServiceApp({
    serviceName: 'booking-service',
    readinessCheck: opts.readinessCheck ?? (async () => true),
    registry,
  });

  const supplierClient = new SupplierSagaClient({
    supplierBaseUrl: opts.supplierBaseUrl ?? DEFAULT_SUPPLIER_BASE_URL,
    secrets: opts.secrets,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.supplierTimeoutMs,
    logger: app.log,
  });

  const idempotencyLocks = new Map<string, Promise<void>>();
  const bookingLocks = new Map<string, Promise<void>>();
  const expiryTimers = new Map<string, NodeJS.Timeout>();
  let isClosing = false;

  function clearExpiryTimer(bookingId: string): void {
    const timer = expiryTimers.get(bookingId);
    if (timer) {
      clearTimeout(timer);
      expiryTimers.delete(bookingId);
    }
  }

  app.addHook('onClose', async () => {
    isClosing = true;
    for (const timer of expiryTimers.values()) {
      clearTimeout(timer);
    }
    expiryTimers.clear();
  });

  type TransitionLogger = SagaLogger & {
    error: (obj: Record<string, unknown>, msg: string) => void;
  };

  async function expireBookingUnlocked(
    bookingId: string,
    logger: TransitionLogger,
    fallbackTraceparent?: unknown,
  ): Promise<
    | { found: false }
    | { found: true; bookingId: string; status: BookingRecord['status']; expired: boolean }
  > {
    clearExpiryTimer(bookingId);

    const booking = await opts.store.getBooking(bookingId);
    if (!booking) {
      return { found: false };
    }

    if (booking.status !== 'PENDING_PAYMENT') {
      return {
        found: true,
        bookingId: booking.bookingId,
        status: booking.status,
        expired: false,
      };
    }

    // Atomically claim PENDING_PAYMENT -> EXPIRED before cancelling holds so a concurrent
    // /pay on another replica cannot confirm after cancel or overwrite CONFIRMED with EXPIRED.
    const updatedAt = new Date(now()).toISOString();
    const expiredBooking: BookingRecord = {
      ...booking,
      status: 'EXPIRED',
      updatedAt,
    };
    const transitionResult = await opts.store.transitionBookingStatus(
      bookingId,
      'PENDING_PAYMENT',
      expiredBooking,
    );
    if (!transitionResult.transitioned) {
      if (!transitionResult.booking) {
        return { found: false };
      }
      return {
        found: true,
        bookingId: transitionResult.booking.bookingId,
        status: transitionResult.booking.status,
        expired: false,
      };
    }

    await cancelSupplierHolds(
      supplierClient,
      transitionResult.booking.supplierHolds,
      logger,
    );
    metrics.bookingsTotal.inc({ status: 'EXPIRED', type: expiredBooking.type });

    const event = buildBookingEvent(
      'booking.cancelled',
      expiredBooking,
      updatedAt,
      fallbackTraceparent,
    );
    try {
      await opts.pubsub.publishBookingEvent(event);
    } catch (err) {
      logger.error(
        { err, bookingId: expiredBooking.bookingId, eventType: event.eventType },
        'Failed to publish booking event after status transition',
      );
      throw err;
    }

    return {
      found: true,
      bookingId: expiredBooking.bookingId,
      status: 'EXPIRED',
      expired: true,
    };
  }

  function expireBooking(
    bookingId: string,
    logger: TransitionLogger,
    fallbackTraceparent?: unknown,
  ) {
    return withLock(bookingLocks, bookingId, () =>
      expireBookingUnlocked(bookingId, logger, fallbackTraceparent),
    );
  }

  function armExpiryTimer(bookingId: string): void {
    clearExpiryTimer(bookingId);
    if (!enableLocalExpiryTimer || isClosing) {
      return;
    }
    const timer = setTimeout(() => {
      expiryTimers.delete(bookingId);
      if (isClosing) {
        return;
      }
      void expireBooking(bookingId, app.log).catch((err: unknown) => {
        app.log.error(
          { err, bookingId },
          'Local fallback booking expiry timer failed',
        );
      });
    }, holdTtlSeconds * 1000);
    timer.unref?.();
    expiryTimers.set(bookingId, timer);
  }

  app.post('/api/v1/bookings', async (request, reply) => {
    const rawIdempotencyKey = request.headers['idempotency-key'];
    const idempotencyKey =
      typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
    if (!idempotencyKey) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'Idempotency-Key header is required',
      });
    }

    const parsed = createBookingBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Bad Request',
        details: parsed.error.flatten(),
      });
    }

    const { offerId, guest, simulateFailure } = parsed.data;

    return withLock(idempotencyLocks, idempotencyKey, async () => {
      const existingId = await opts.store.getBookingIdByIdempotencyKey(idempotencyKey);
      if (existingId) {
        const existing = await opts.store.getBooking(existingId);
        if (!existing) {
          return reply.code(409).send({
            error: 'Conflict',
            message: 'Idempotency key is already mapped to an unavailable booking',
          });
        }
        return reply.code(200).send(sanitizeBooking(existing));
      }

      const offer = await opts.store.getOffer(offerId);
      if (!offer) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'Offer not found',
        });
      }

      const currentMs = now();
      const offerExpiresMs = Date.parse(offer.expiresAt);
      if (Number.isNaN(offerExpiresMs) || offerExpiresMs <= currentMs) {
        return reply.code(410).send({
          error: 'Gone',
          message: 'Offer has expired',
        });
      }

      const itemIds = extractOfferItemIds(offer);
      if (!itemIds.ok) {
        return reply.code(422).send({
          error: 'Unprocessable Entity',
          message: itemIds.error,
        });
      }

      let passportCiphertext: string;
      try {
        passportCiphertext = await opts.kms.encryptPii(guest.passportNumber);
      } catch (err) {
        request.log.error({ err, offerId }, 'Failed to encrypt guest passport via KMS');
        return reply.code(502).send({
          error: 'Bad Gateway',
          message: 'Failed to encrypt guest PII',
        });
      }

      const passportMasked = maskPassport(guest.passportNumber);
      const sagaResult = await runHoldSaga({
        client: supplierClient,
        offer,
        hotelItemId: itemIds.hotelItemId,
        flightItemId: itemIds.flightItemId,
        guestName: guest.fullName,
        logger: request.log,
      });

      const bookingId = `bk-${randomUUID()}`;
      const timestampMs = now();
      const createdAt = new Date(timestampMs).toISOString();
      const expiresAt = new Date(timestampMs + holdTtlSeconds * 1000).toISOString();

      if (!sagaResult.ok) {
        const failedRecord: BookingRecord = {
          bookingId,
          idempotencyKey,
          offerId: offer.offerId,
          type: offer.type,
          status: sagaResult.status,
          guest: {
            fullName: guest.fullName,
            email: guest.email,
            passportCiphertext,
            passportMasked,
          },
          totalPriceVnd: offer.totalPriceVnd,
          supplierHolds: sagaResult.supplierHolds,
          ...(simulateFailure !== undefined ? { simulateFailure } : {}),
          createdAt,
          updatedAt: createdAt,
          expiresAt: createdAt,
        };

        const saveResult = await opts.store.saveBookingWithIdempotency(failedRecord);
        if (!saveResult.created) {
          const existing = await opts.store.getBooking(saveResult.existingBookingId);
          if (existing) {
            return reply.code(200).send(sanitizeBooking(existing));
          }
          return reply.code(409).send({
            error: 'Conflict',
            message: 'Idempotency key is already mapped to an unavailable booking',
          });
        }

        metrics.bookingsTotal.inc({ status: sagaResult.status, type: offer.type });
        if (sagaResult.compensationAttempted) {
          metrics.sagaCompensationsTotal.inc({
            outcome:
              sagaResult.status === 'FAILED_COMPENSATED' ? 'compensated' : 'failed',
          });
        }

        return reply.code(502).send({
          bookingId: failedRecord.bookingId,
          status: sagaResult.status,
          error: sagaResult.error,
        });
      }

      const pendingRecord: BookingRecord = {
        bookingId,
        idempotencyKey,
        offerId: offer.offerId,
        type: offer.type,
        status: 'PENDING_PAYMENT',
        guest: {
          fullName: guest.fullName,
          email: guest.email,
          passportCiphertext,
          passportMasked,
        },
        totalPriceVnd: offer.totalPriceVnd,
        supplierHolds: sagaResult.supplierHolds,
        ...(simulateFailure !== undefined ? { simulateFailure } : {}),
        createdAt,
        updatedAt: createdAt,
        expiresAt,
      };

      let saveResult: SaveBookingWithIdempotencyResult;
      try {
        saveResult = await opts.store.saveBookingWithIdempotency(pendingRecord);
      } catch (err) {
        const cancelResult = await cancelSupplierHolds(
          supplierClient,
          sagaResult.supplierHolds,
          request.log,
        );
        request.log.error(
          {
            err,
            bookingId,
            supplierHolds: sagaResult.supplierHolds,
            cancelErrors: cancelResult.errors,
          },
          'Failed to persist PENDING_PAYMENT booking after acquiring holds; attempted hold cancellation',
        );
        throw err;
      }
      if (!saveResult.created) {
        // Cross-replica race: release the duplicate holds and return the winning booking.
        await cancelSupplierHolds(supplierClient, sagaResult.supplierHolds, request.log);
        const existing = await opts.store.getBooking(saveResult.existingBookingId);
        if (existing) {
          return reply.code(200).send(sanitizeBooking(existing));
        }
        return reply.code(409).send({
          error: 'Conflict',
          message: 'Idempotency key is already mapped to an unavailable booking',
        });
      }

      metrics.bookingsTotal.inc({ status: 'PENDING_PAYMENT', type: offer.type });

      const targetUrl = `${selfBaseUrl}/internal/bookings/${encodeURIComponent(bookingId)}/expire`;
      try {
        await opts.tasks.enqueueBookingExpiry({
          bookingId,
          targetUrl,
          delaySeconds: holdTtlSeconds,
        });
      } catch (err) {
        request.log.warn(
          { err, bookingId },
          'Failed to enqueue Cloud Tasks booking expiry; relying on fallback timer and reconciler',
        );
      }

      armExpiryTimer(bookingId);

      return reply.code(201).send({
        bookingId: pendingRecord.bookingId,
        status: 'PENDING_PAYMENT',
        expiresAt: pendingRecord.expiresAt,
        supplierHolds: pendingRecord.supplierHolds,
        totalPriceVnd: pendingRecord.totalPriceVnd,
      });
    });
  });

  app.post<{ Params: { id: string } }>(
    '/api/v1/bookings/:id/pay',
    async (request, reply) => {
      const bookingId = request.params.id;

      return withLock(bookingLocks, bookingId, async () => {
        const booking = await opts.store.getBooking(bookingId);
        if (!booking) {
          return reply.code(404).send({
            error: 'Not Found',
            message: 'Booking not found',
          });
        }

        if (booking.status === 'CONFIRMED' || booking.status === 'FULFILLED') {
          return reply.code(200).send({
            bookingId: booking.bookingId,
            status: booking.status,
          });
        }

        if (booking.status !== 'PENDING_PAYMENT') {
          return reply.code(409).send({
            error: 'Conflict',
            bookingId: booking.bookingId,
            status: booking.status,
            message: `Cannot pay booking in status ${booking.status}`,
          });
        }

        const currentMs = now();
        if (Date.parse(booking.expiresAt) <= currentMs) {
          await expireBookingUnlocked(
            bookingId,
            request.log,
            request.headers.traceparent,
          );
          return reply.code(409).send({
            error: 'Conflict',
            bookingId: booking.bookingId,
            status: 'EXPIRED',
            message: 'Booking hold has expired',
          });
        }

        let latestBooking: BookingRecord = booking;
        let confirmedHolds: SupplierHolds;
        try {
          confirmedHolds = await confirmSupplierHolds(
            supplierClient,
            booking.supplierHolds,
            async (updatedHolds) => {
              const partialUpdate: BookingRecord = {
                ...latestBooking,
                supplierHolds: updatedHolds,
                updatedAt: new Date(now()).toISOString(),
              };
              const partialTransition = await opts.store.transitionBookingStatus(
                bookingId,
                'PENDING_PAYMENT',
                partialUpdate,
              );
              if (partialTransition.booking) {
                latestBooking = partialTransition.booking;
              }
            },
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          request.log.warn(
            { err, bookingId },
            'Supplier confirm failed during payment',
          );
          return reply.code(502).send({
            error: 'Bad Gateway',
            bookingId: booking.bookingId,
            status: latestBooking.status,
            message,
          });
        }

        const updatedAt = new Date(now()).toISOString();
        const confirmedBooking: BookingRecord = {
          ...latestBooking,
          status: 'CONFIRMED',
          supplierHolds: confirmedHolds,
          updatedAt,
        };
        const transitionResult = await opts.store.transitionBookingStatus(
          bookingId,
          'PENDING_PAYMENT',
          confirmedBooking,
        );
        if (!transitionResult.transitioned) {
          if (!transitionResult.booking) {
            return reply.code(404).send({
              error: 'Not Found',
              message: 'Booking not found',
            });
          }
          if (
            transitionResult.booking.status === 'CONFIRMED' ||
            transitionResult.booking.status === 'FULFILLED'
          ) {
            clearExpiryTimer(bookingId);
            return reply.code(200).send({
              bookingId: transitionResult.booking.bookingId,
              status: transitionResult.booking.status,
            });
          }
          return reply.code(409).send({
            error: 'Conflict',
            bookingId: transitionResult.booking.bookingId,
            status: transitionResult.booking.status,
            message: `Cannot pay booking in status ${transitionResult.booking.status}`,
          });
        }

        clearExpiryTimer(bookingId);
        metrics.bookingsTotal.inc({
          status: 'CONFIRMED',
          type: confirmedBooking.type,
        });

        const event = buildBookingEvent(
          'booking.confirmed',
          confirmedBooking,
          updatedAt,
          request.headers.traceparent,
        );
        try {
          await opts.pubsub.publishBookingEvent(event);
        } catch (err) {
          request.log.error(
            { err, bookingId: confirmedBooking.bookingId, eventType: event.eventType },
            'Failed to publish booking event after status transition',
          );
          return reply.code(502).send({
            error: 'Bad Gateway',
            bookingId: confirmedBooking.bookingId,
            status: 'CONFIRMED',
            message: 'Booking confirmed, but failed to publish booking.confirmed event',
          });
        }

        return reply.code(200).send({
          bookingId: confirmedBooking.bookingId,
          status: 'CONFIRMED',
          supplierHolds: confirmedBooking.supplierHolds,
        });
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/internal/bookings/:id/expire',
    async (request, reply) => {
      const result = await expireBooking(
        request.params.id,
        request.log,
        request.headers.traceparent,
      );
      if (!result.found) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'Booking not found',
        });
      }

      return reply.code(200).send({
        bookingId: result.bookingId,
        status: result.status,
        expired: result.expired,
      });
    },
  );

  app.post('/internal/reconcile', async (request, reply) => {
    const overdue = await opts.store.findExpiredPendingBookings(
      new Date(now()).toISOString(),
    );

    let expiredCount = 0;
    let failedCount = 0;
    for (const record of overdue) {
      try {
        const result = await expireBooking(record.bookingId, request.log);
        if (result.found && result.expired) {
          expiredCount += 1;
        }
      } catch (err) {
        failedCount += 1;
        request.log.error(
          { err, bookingId: record.bookingId },
          'Failed to expire overdue booking during reconcile sweep',
        );
      }
    }

    return reply.code(200).send({ expiredCount, failedCount });
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/bookings/:id',
    async (request, reply) => {
      const booking = await opts.store.getBooking(request.params.id);
      if (!booking) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'Booking not found',
        });
      }
      return reply.code(200).send(sanitizeBooking(booking));
    },
  );

  return app;
}
