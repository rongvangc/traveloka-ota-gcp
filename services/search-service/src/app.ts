import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Registry, collectDefaultMetrics } from 'prom-client';
import { z } from 'zod';
import {
  createServiceApp,
  type Firestore,
  type OfferSnapshot,
  type SecretCacheClient,
} from '@ota/shared';
import type { CircuitBreakerOptions } from './circuit-breaker';
import {
  SupplierClient,
  type FlightItem,
  type HotelItem,
  type SupplierName,
} from './supplier-client';

const DEFAULT_SUPPLIER_BASE_URL = 'http://localhost:4000';
const DEFAULT_OFFER_TTL_MS = 15 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface OfferStore {
  saveOffer(offer: OfferSnapshot): Promise<void>;
}

export function createFirestoreOfferStore(firestore: Firestore): OfferStore {
  return {
    async saveOffer(offer: OfferSnapshot): Promise<void> {
      await firestore.collection('offers').doc(offer.offerId).set(offer);
    },
  };
}

export interface SearchAppOptions {
  supplierBaseUrl?: string;
  offerStore: OfferStore;
  secrets: Pick<SecretCacheClient, 'getSecret' | 'invalidate'>;
  registry?: Registry;
  fetchImpl?: typeof fetch;
  supplierTimeoutMs?: number;
  supplierMaxRetries?: number;
  circuitBreakerOptions?: Omit<CircuitBreakerOptions, 'onStateChange'>;
  offerTtlMs?: number;
  readinessCheck?: () => Promise<boolean>;
  now?: () => number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const isoDateSchema = z
  .string()
  .trim()
  .refine(isValidIsoCalendarDate, { message: 'Expected valid YYYY-MM-DD date' });

const searchQuerySchema = z
  .object({
    destination: z
      .string()
      .trim()
      .min(1)
      .transform((value) => value.toUpperCase()),
    checkIn: isoDateSchema,
    checkOut: isoDateSchema,
    type: z.enum(['hotel', 'flight', 'combo']).default('combo'),
  })
  .refine((query) => query.checkOut > query.checkIn, {
    message: 'checkOut must be after checkIn',
    path: ['checkOut'],
  });

function computeNights(checkIn: string, checkOut: string): number {
  const start = Date.parse(`${checkIn}T00:00:00.000Z`);
  const end = Date.parse(`${checkOut}T00:00:00.000Z`);
  return Math.round((end - start) / MS_PER_DAY);
}

function buildHotelOffers(
  hotels: HotelItem[],
  destination: string,
  checkIn: string,
  checkOut: string,
  nights: number,
  createdAt: string,
  expiresAt: string,
): OfferSnapshot[] {
  return hotels.map((hotel) => ({
    offerId: `off-${randomUUID()}`,
    type: 'hotel',
    destination,
    checkIn,
    checkOut,
    hotel: { ...hotel },
    totalPriceVnd: hotel.pricePerNightVnd * nights,
    createdAt,
    expiresAt,
  }));
}

function buildFlightOffers(
  flights: FlightItem[],
  destination: string,
  checkIn: string,
  checkOut: string,
  createdAt: string,
  expiresAt: string,
): OfferSnapshot[] {
  return flights.map((flight) => ({
    offerId: `off-${randomUUID()}`,
    type: 'flight',
    destination,
    checkIn,
    checkOut,
    flight: { ...flight },
    totalPriceVnd: flight.priceVnd,
    createdAt,
    expiresAt,
  }));
}

function buildComboOffers(
  hotels: HotelItem[],
  flights: FlightItem[],
  destination: string,
  checkIn: string,
  checkOut: string,
  nights: number,
  createdAt: string,
  expiresAt: string,
): OfferSnapshot[] {
  const offers: OfferSnapshot[] = [];
  for (const hotel of hotels) {
    for (const flight of flights) {
      offers.push({
        offerId: `off-${randomUUID()}`,
        type: 'combo',
        destination,
        checkIn,
        checkOut,
        hotel: { ...hotel },
        flight: { ...flight },
        totalPriceVnd: hotel.pricePerNightVnd * nights + flight.priceVnd,
        createdAt,
        expiresAt,
      });
    }
  }
  return offers;
}

export function buildSearchApp(opts: SearchAppOptions): FastifyInstance {
  const registry = opts.registry ?? new Registry();
  if (!opts.registry) {
    registry.setDefaultLabels({ service: 'search-service' });
    collectDefaultMetrics({ register: registry });
  }

  const app = createServiceApp({
    serviceName: 'search-service',
    readinessCheck: opts.readinessCheck ?? (async () => true),
    registry,
  });

  const now = opts.now ?? (() => Date.now());
  const offerTtlMs = opts.offerTtlMs ?? DEFAULT_OFFER_TTL_MS;

  const supplierClient = new SupplierClient({
    supplierBaseUrl: opts.supplierBaseUrl ?? DEFAULT_SUPPLIER_BASE_URL,
    secrets: opts.secrets,
    registry,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.supplierTimeoutMs,
    maxRetries: opts.supplierMaxRetries,
    circuitBreakerOptions: opts.circuitBreakerOptions,
    logger: app.log,
  });

  app.get('/api/v1/search', async (request, reply) => {
    const parsed = searchQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Bad Request',
        details: parsed.error.flatten(),
      });
    }

    const { destination, checkIn, checkOut, type } = parsed.data;
    const nights = computeNights(checkIn, checkOut);
    const degradedSuppliers: SupplierName[] = [];

    const wantHotel = type === 'hotel' || type === 'combo';
    const wantFlight = type === 'flight' || type === 'combo';

    const [hotelResult, flightResult] = await Promise.all([
      wantHotel
        ? supplierClient
            .searchHotels({ destination, checkIn, checkOut })
            .then((items) => ({
              ok: true as const,
              items: items.filter((item) => item.availableRooms > 0),
            }))
            .catch((err: unknown) => {
              request.log.warn(
                { err, supplier: 'hotel', destination, checkIn, checkOut },
                'Hotel supplier degraded during search',
              );
              return { ok: false as const };
            })
        : Promise.resolve(undefined),
      wantFlight
        ? supplierClient
            .searchFlights({ destination, checkIn, checkOut })
            .then((items) => ({
              ok: true as const,
              items: items.filter((item) => item.seatsAvailable > 0),
            }))
            .catch((err: unknown) => {
              request.log.warn(
                { err, supplier: 'flight', destination, checkIn, checkOut },
                'Flight supplier degraded during search',
              );
              return { ok: false as const };
            })
        : Promise.resolve(undefined),
    ]);

    if (hotelResult && !hotelResult.ok) {
      degradedSuppliers.push('hotel');
    }
    if (flightResult && !flightResult.ok) {
      degradedSuppliers.push('flight');
    }

    const hotels = hotelResult?.ok ? hotelResult.items : undefined;
    const flights = flightResult?.ok ? flightResult.items : undefined;

    const createdMs = now();
    const createdAt = new Date(createdMs).toISOString();
    const expiresAt = new Date(createdMs + offerTtlMs).toISOString();

    let offers: OfferSnapshot[] = [];
    if (type === 'hotel' && hotels) {
      offers = buildHotelOffers(
        hotels,
        destination,
        checkIn,
        checkOut,
        nights,
        createdAt,
        expiresAt,
      );
    } else if (type === 'flight' && flights) {
      offers = buildFlightOffers(
        flights,
        destination,
        checkIn,
        checkOut,
        createdAt,
        expiresAt,
      );
    } else if (type === 'combo') {
      if (hotels && flights) {
        offers = buildComboOffers(
          hotels,
          flights,
          destination,
          checkIn,
          checkOut,
          nights,
          createdAt,
          expiresAt,
        );
      } else if (hotels) {
        offers = buildHotelOffers(
          hotels,
          destination,
          checkIn,
          checkOut,
          nights,
          createdAt,
          expiresAt,
        );
      } else if (flights) {
        offers = buildFlightOffers(
          flights,
          destination,
          checkIn,
          checkOut,
          createdAt,
          expiresAt,
        );
      }
    }

    offers.sort((a, b) => a.totalPriceVnd - b.totalPriceVnd);

    await Promise.all(offers.map((offer) => opts.offerStore.saveOffer(offer)));

    return reply.code(200).send({
      offers,
      degradedSuppliers,
    });
  });

  return app;
}
