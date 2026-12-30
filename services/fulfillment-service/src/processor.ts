import {
  SpanStatusCode,
  context,
  propagation,
  trace,
} from '@opentelemetry/api';
import { Counter, Registry } from 'prom-client';
import { z } from 'zod';
import type {
  AuditLogClient,
  BookingRecord,
  Firestore,
  KmsClient,
  PubSubReceivedMessage,
  StorageClient,
  VoucherMetadata,
} from '@ota/shared';

const DEFAULT_SIGNED_URL_TTL_SECONDS = 3600;
const TRACER_NAME = 'fulfillment-service';

const bookingEventSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.enum(['booking.confirmed', 'booking.cancelled']),
  bookingId: z
    .string()
    .min(1)
    .refine(
      (id) => !id.includes('/') && !id.includes('\\') && id !== '.' && id !== '..',
      'bookingId must be a single safe identifier segment',
    ),
  bookingType: z.enum(['hotel', 'flight', 'combo']),
  occurredAt: z.string().min(1),
  traceparent: z.string().min(1).optional(),
});

export type MarkFulfilledResult =
  | { transitioned: true }
  | {
      transitioned: false;
      reason: 'already_fulfilled' | 'invalid_status' | 'not_found';
    };

export interface FulfillmentBookingStore {
  getBooking(bookingId: string): Promise<BookingRecord | null>;
  markFulfilled(
    bookingId: string,
    voucher: VoucherMetadata,
    updatedAt: string,
  ): Promise<MarkFulfilledResult>;
}

export interface FulfillmentLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface FulfillmentProcessorDeps {
  bookingStore: FulfillmentBookingStore;
  kms: Pick<KmsClient, 'signDigest'>;
  storage: Pick<StorageClient, 'uploadVoucher' | 'createSignedUrl'>;
  auditLog: Pick<AuditLogClient, 'writeBookingAudit'>;
  registry?: Registry;
  logger: FulfillmentLogger;
  now?: () => Date;
  signedUrlTtlSeconds?: number;
}

export interface FulfillmentProcessor {
  handleMessage(msg: PubSubReceivedMessage): Promise<void>;
}

function getOrCreateMessagesCounter(registry: Registry): Counter<'outcome'> {
  const existing = registry.getSingleMetric('ota_fulfillment_messages_total');
  if (existing instanceof Counter) {
    return existing as Counter<'outcome'>;
  }
  return new Counter({
    name: 'ota_fulfillment_messages_total',
    help: 'Total Pub/Sub fulfillment messages processed by outcome',
    labelNames: ['outcome'] as const,
    registers: [registry],
  });
}

function buildVoucherJson(booking: BookingRecord, issuedAt: string): string {
  const payload = {
    bookingId: booking.bookingId,
    offerId: booking.offerId,
    type: booking.type,
    guestName: booking.guest.fullName,
    guestEmail: booking.guest.email,
    passportMasked: booking.guest.passportMasked,
    supplierHolds: booking.supplierHolds,
    totalPriceVnd: booking.totalPriceVnd,
    issuedAt,
  };
  return JSON.stringify(payload);
}

function buildVoucherText(
  booking: BookingRecord,
  issuedAt: string,
  signature: string,
): string {
  const lines = [
    'TRAVELOKA OTA VOUCHER',
    '=====================',
    `Booking ID: ${booking.bookingId}`,
    `Offer ID: ${booking.offerId}`,
    `Type: ${booking.type}`,
    `Guest: ${booking.guest.fullName}`,
    `Email: ${booking.guest.email}`,
    `Passport: ${booking.guest.passportMasked}`,
    `Total Price (VND): ${booking.totalPriceVnd}`,
  ];
  if (booking.supplierHolds.hotelConfirmRef) {
    lines.push(`Hotel Confirm Ref: ${booking.supplierHolds.hotelConfirmRef}`);
  }
  if (booking.supplierHolds.hotelHoldId) {
    lines.push(`Hotel Hold ID: ${booking.supplierHolds.hotelHoldId}`);
  }
  if (booking.supplierHolds.flightConfirmRef) {
    lines.push(`Flight Confirm Ref: ${booking.supplierHolds.flightConfirmRef}`);
  }
  if (booking.supplierHolds.flightHoldId) {
    lines.push(`Flight Hold ID: ${booking.supplierHolds.flightHoldId}`);
  }
  lines.push(`Issued At: ${issuedAt}`);
  lines.push(`Signature: ${signature}`);
  return `${lines.join('\n')}\n`;
}

export function createFirestoreFulfillmentStore(
  firestore: Firestore,
): FulfillmentBookingStore {
  return {
    async getBooking(bookingId: string): Promise<BookingRecord | null> {
      const snap = await firestore.collection('bookings').doc(bookingId).get();
      if (!snap.exists) {
        return null;
      }
      return snap.data() as BookingRecord;
    },

    async markFulfilled(
      bookingId: string,
      voucher: VoucherMetadata,
      updatedAt: string,
    ): Promise<MarkFulfilledResult> {
      const bookingRef = firestore.collection('bookings').doc(bookingId);
      return firestore.runTransaction(async (tx) => {
        const snap = await tx.get(bookingRef);
        if (!snap.exists) {
          return { transitioned: false as const, reason: 'not_found' as const };
        }
        const current = snap.data() as BookingRecord;
        if (current.status === 'FULFILLED') {
          return {
            transitioned: false as const,
            reason: 'already_fulfilled' as const,
          };
        }
        if (current.status !== 'CONFIRMED') {
          return {
            transitioned: false as const,
            reason: 'invalid_status' as const,
          };
        }
        tx.update(bookingRef, {
          status: 'FULFILLED',
          voucher,
          updatedAt,
        });
        return { transitioned: true as const };
      });
    },
  };
}

export function createFulfillmentProcessor(
  deps: FulfillmentProcessorDeps,
): FulfillmentProcessor {
  const registry = deps.registry ?? new Registry();
  const messagesTotal = getOrCreateMessagesCounter(registry);
  const now = deps.now ?? (() => new Date());
  const signedUrlTtlSeconds =
    deps.signedUrlTtlSeconds ?? DEFAULT_SIGNED_URL_TTL_SECONDS;
  const tracer = trace.getTracer(TRACER_NAME);

  return {
    async handleMessage(msg: PubSubReceivedMessage): Promise<void> {
      let raw: unknown;
      try {
        raw = JSON.parse(msg.data.toString('utf8'));
      } catch (err) {
        messagesTotal.inc({ outcome: 'nacked_dlq' });
        deps.logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            attributeKeys: Object.keys(msg.attributes ?? {}),
          },
          'Nacking malformed non-JSON Pub/Sub message',
        );
        msg.nack();
        return;
      }

      const parsed = bookingEventSchema.safeParse(raw);
      if (!parsed.success) {
        messagesTotal.inc({ outcome: 'nacked_dlq' });
        deps.logger.warn(
          {
            issues: parsed.error.issues,
            attributeKeys: Object.keys(msg.attributes ?? {}),
          },
          'Nacking schema-invalid Pub/Sub booking event',
        );
        msg.nack();
        return;
      }

      const event = parsed.data;
      const carrier: Record<string, string> = {};
      const traceparent = msg.attributes?.traceparent || event.traceparent;
      if (traceparent) {
        carrier.traceparent = traceparent;
      }
      const parentContext = propagation.extract(context.active(), carrier);

      await tracer.startActiveSpan(
        'fulfillment.process_message',
        {
          attributes: {
            'messaging.system': 'gcp_pubsub',
            'ota.booking.id': event.bookingId,
            'ota.event.id': event.eventId,
            'ota.event.type': event.eventType,
          },
        },
        parentContext,
        async (span) => {
          let settled = false;
          try {
            if (event.eventType !== 'booking.confirmed') {
              await deps.auditLog.writeBookingAudit({
                event: 'BOOKING_EVENT_IGNORED',
                eventId: event.eventId,
                eventType: event.eventType,
                bookingId: event.bookingId,
                bookingType: event.bookingType,
                occurredAt: event.occurredAt,
              });
              messagesTotal.inc({ outcome: 'ignored_event' });
              deps.logger.info(
                {
                  bookingId: event.bookingId,
                  eventId: event.eventId,
                  eventType: event.eventType,
                },
                'Ignored non-confirmation booking event',
              );
              settled = true;
              msg.ack();
              return;
            }

            const booking = await deps.bookingStore.getBooking(event.bookingId);
            if (!booking) {
              messagesTotal.inc({ outcome: 'nacked_dlq' });
              deps.logger.error(
                { bookingId: event.bookingId, eventId: event.eventId },
                'Booking record not found for fulfillment; nacking toward DLQ',
              );
              settled = true;
              msg.nack();
              return;
            }

            if (booking.status === 'FULFILLED') {
              messagesTotal.inc({ outcome: 'duplicate_skipped' });
              deps.logger.info(
                { bookingId: booking.bookingId, eventId: event.eventId },
                'Skipping already-fulfilled booking event idempotently',
              );
              settled = true;
              msg.ack();
              return;
            }

            if (booking.status !== 'CONFIRMED') {
              messagesTotal.inc({ outcome: 'ignored_event' });
              deps.logger.warn(
                {
                  bookingId: booking.bookingId,
                  eventId: event.eventId,
                  status: booking.status,
                },
                'Ignoring booking.confirmed event for booking not in CONFIRMED status',
              );
              settled = true;
              msg.ack();
              return;
            }

            if (booking.simulateFailure === true) {
              messagesTotal.inc({ outcome: 'nacked_dlq' });
              deps.logger.warn(
                { bookingId: booking.bookingId, eventId: event.eventId },
                'Simulated fulfillment failure triggered; nacking toward DLQ',
              );
              settled = true;
              msg.nack();
              return;
            }

            const issuedAt = now().toISOString();
            const voucherJson = buildVoucherJson(booking, issuedAt);
            const signature = await deps.kms.signDigest(voucherJson);
            const voucherText = buildVoucherText(booking, issuedAt, signature);

            const objectPath = `vouchers/${booking.bookingId}.json`;
            const textObjectPath = `vouchers/${booking.bookingId}.txt`;

            await Promise.all([
              deps.storage.uploadVoucher(
                objectPath,
                voucherJson,
                'application/json',
              ),
              deps.storage.uploadVoucher(
                textObjectPath,
                voucherText,
                'text/plain; charset=utf-8',
              ),
            ]);

            const signedUrl = await deps.storage.createSignedUrl(
              objectPath,
              signedUrlTtlSeconds,
            );

            const voucher: VoucherMetadata = {
              objectPath,
              textObjectPath,
              signature,
              signedUrl,
              issuedAt,
            };

            await deps.auditLog.writeBookingAudit({
              event: 'VOUCHER_ISSUED',
              bookingId: booking.bookingId,
              bookingType: booking.type,
              objectPath,
              signature,
              issuedAt,
            });

            const markResult = await deps.bookingStore.markFulfilled(
              booking.bookingId,
              voucher,
              issuedAt,
            );
            if (!markResult.transitioned) {
              if (markResult.reason === 'already_fulfilled') {
                messagesTotal.inc({ outcome: 'duplicate_skipped' });
                deps.logger.info(
                  { bookingId: booking.bookingId, eventId: event.eventId },
                  'Booking was fulfilled concurrently; skipping duplicate idempotently',
                );
                settled = true;
                msg.ack();
                return;
              }
              if (markResult.reason === 'invalid_status') {
                messagesTotal.inc({ outcome: 'ignored_event' });
                deps.logger.warn(
                  { bookingId: booking.bookingId, eventId: event.eventId },
                  'Booking left CONFIRMED status before fulfillment commit; ignoring event',
                );
                settled = true;
                msg.ack();
                return;
              }
              messagesTotal.inc({ outcome: 'nacked_dlq' });
              deps.logger.error(
                { bookingId: booking.bookingId, eventId: event.eventId },
                'Booking record vanished before fulfillment commit; nacking toward DLQ',
              );
              settled = true;
              msg.nack();
              return;
            }

            messagesTotal.inc({ outcome: 'fulfilled' });
            deps.logger.info(
              {
                bookingId: booking.bookingId,
                eventId: event.eventId,
                objectPath,
              },
              'Fulfilled booking and issued signed voucher',
            );
            settled = true;
            msg.ack();
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            span.recordException(error);
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: error.message,
            });
            deps.logger.error(
              {
                err: error,
                bookingId: event.bookingId,
                eventId: event.eventId,
              },
              'Failed to process fulfillment message; nacking toward DLQ',
            );
            if (!settled) {
              messagesTotal.inc({ outcome: 'nacked_dlq' });
              settled = true;
              msg.nack();
            }
          } finally {
            span.end();
          }
        },
      );
    },
  };
}
