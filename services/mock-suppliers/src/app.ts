import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Registry } from 'prom-client';
import { z } from 'zod';
import {
  createServiceApp,
  type SupplierFaultConfig,
  type SupplierFaultProfile,
} from '@ota/shared';
import {
  DEFAULT_CHECK_IN,
  DEFAULT_CHECK_OUT,
  findFlightById,
  findHotelById,
  searchFlights,
  searchHotels,
} from './inventory';

const DEV_HOTEL_SUPPLIER_KEY = 'dev-hotel-supplier-key';
const DEV_FLIGHT_SUPPLIER_KEY = 'dev-flight-supplier-key';
const HOLD_TTL_MS = 15 * 60 * 1000;

type SupplierKind = 'hotel' | 'flight';
type HoldStatus = 'HELD' | 'CONFIRMED' | 'CANCELLED';

interface HoldRecord {
  holdId: string;
  supplier: SupplierKind;
  itemId: string;
  checkIn: string;
  checkOut: string;
  guestName: string;
  status: HoldStatus;
  supplierRef: string;
  expiresAt: string;
}

export interface SuppliersAppOptions {
  hotelSupplierKey?: string;
  flightSupplierKey?: string;
  registry?: Registry;
}

const searchQuerySchema = z.object({
  destination: z.string().trim().min(1),
  checkIn: z.string().trim().min(1).optional(),
  checkOut: z.string().trim().min(1).optional(),
});

const holdBodySchema = z.object({
  itemId: z.string().trim().min(1),
  checkIn: z.string().trim().min(1),
  checkOut: z.string().trim().min(1),
  guestName: z.string().trim().min(1),
});

const holdIdBodySchema = z.object({
  holdId: z.string().trim().min(1),
});

const faultProfileSchema = z
  .object({
    latencyMs: z.number().finite().min(0).max(30_000).optional(),
    errorRate: z.number().finite().min(0).max(1).optional(),
    forceHoldFail: z.boolean().optional(),
  })
  .strict();

const faultConfigSchema = z
  .object({
    hotel: faultProfileSchema.optional(),
    flight: faultProfileSchema.optional(),
  })
  .strict();

function resolveSupplierKey(
  provided: string | undefined,
  envValue: string | undefined,
  devDefault: string,
  envName: string,
): { key: string; usedDevDefault: boolean } {
  if (provided !== undefined) {
    if (!provided) {
      throw new Error(`${envName} must be non-empty`);
    }
    return { key: provided, usedDevDefault: false };
  }
  if (envValue !== undefined) {
    if (!envValue) {
      throw new Error(`${envName} must be non-empty`);
    }
    return { key: envValue, usedDevDefault: false };
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${envName} must be set when NODE_ENV=production`);
  }
  return { key: devDefault, usedDevDefault: true };
}

function keysMatch(headerValue: unknown, expectedKey: string): boolean {
  if (typeof headerValue !== 'string') {
    return false;
  }
  const actualBuf = Buffer.from(headerValue, 'utf8');
  const expectedBuf = Buffer.from(expectedKey, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function cloneFaultProfile(
  profile: SupplierFaultProfile | undefined,
): SupplierFaultProfile | undefined {
  if (!profile) {
    return undefined;
  }
  const copy: SupplierFaultProfile = {};
  if (profile.latencyMs !== undefined) {
    copy.latencyMs = profile.latencyMs;
  }
  if (profile.errorRate !== undefined) {
    copy.errorRate = profile.errorRate;
  }
  if (profile.forceHoldFail !== undefined) {
    copy.forceHoldFail = profile.forceHoldFail;
  }
  return copy;
}

function cloneFaultConfig(config: SupplierFaultConfig): SupplierFaultConfig {
  const copy: SupplierFaultConfig = {};
  const hotel = cloneFaultProfile(config.hotel);
  const flight = cloneFaultProfile(config.flight);
  if (hotel && Object.keys(hotel).length > 0) {
    copy.hotel = hotel;
  }
  if (flight && Object.keys(flight).length > 0) {
    copy.flight = flight;
  }
  return copy;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildSuppliersApp(opts: SuppliersAppOptions = {}): FastifyInstance {
  const hotelKey = resolveSupplierKey(
    opts.hotelSupplierKey,
    process.env.HOTEL_SUPPLIER_KEY,
    DEV_HOTEL_SUPPLIER_KEY,
    'HOTEL_SUPPLIER_KEY',
  );
  const flightKey = resolveSupplierKey(
    opts.flightSupplierKey,
    process.env.FLIGHT_SUPPLIER_KEY,
    DEV_FLIGHT_SUPPLIER_KEY,
    'FLIGHT_SUPPLIER_KEY',
  );

  const app = createServiceApp({
    serviceName: 'mock-suppliers',
    readinessCheck: async () => true,
    registry: opts.registry,
  });

  if (hotelKey.usedDevDefault || flightKey.usedDevDefault) {
    app.log.warn(
      'Using dev-only default supplier keys; set HOTEL_SUPPLIER_KEY and FLIGHT_SUPPLIER_KEY in production',
    );
  }

  let activeFaults: SupplierFaultConfig = {};
  const holds: Record<SupplierKind, Map<string, HoldRecord>> = {
    hotel: new Map<string, HoldRecord>(),
    flight: new Map<string, HoldRecord>(),
  };

  const supplierKeys: Record<SupplierKind, string> = {
    hotel: hotelKey.key,
    flight: flightKey.key,
  };

  async function requireSupplierKey(
    supplier: SupplierKind,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    if (!keysMatch(request.headers['x-supplier-key'], supplierKeys[supplier])) {
      await reply.code(401).send({
        error: 'Unauthorized',
        message: 'Invalid or missing X-Supplier-Key',
      });
      return false;
    }
    return true;
  }

  async function applyFaults(
    supplier: SupplierKind,
    operation: 'search' | 'hold' | 'confirm' | 'cancel',
    reply: FastifyReply,
  ): Promise<boolean> {
    const profile = activeFaults[supplier];
    if (!profile) {
      return true;
    }

    if (profile.latencyMs && profile.latencyMs > 0) {
      await sleep(profile.latencyMs);
    }

    if (operation === 'hold' && profile.forceHoldFail) {
      await reply.code(503).send({
        error: 'Service Unavailable',
        message: 'Injected supplier hold failure',
        supplier,
      });
      return false;
    }

    if (
      profile.errorRate !== undefined &&
      profile.errorRate > 0 &&
      (profile.errorRate >= 1 || Math.random() < profile.errorRate)
    ) {
      await reply.code(503).send({
        error: 'Service Unavailable',
        message: 'Injected supplier error',
        supplier,
      });
      return false;
    }

    return true;
  }

  function registerSupplierRoutes(
    supplier: SupplierKind,
    prefix: '/hotels' | '/flights',
    refPrefix: 'HTL' | 'FLT',
    idPrefix: 'htl' | 'flt',
    itemExists: (id: string) => boolean,
  ): void {
    app.get(`${prefix}/search`, async (request, reply) => {
      if (!(await requireSupplierKey(supplier, request, reply))) {
        return reply;
      }

      const parsed = searchQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Bad Request',
          details: parsed.error.flatten(),
        });
      }

      if (!(await applyFaults(supplier, 'search', reply))) {
        return reply;
      }

      const { destination, checkIn, checkOut } = parsed.data;
      if (supplier === 'hotel') {
        return reply.code(200).send({
          supplier: 'hotel',
          items: searchHotels(destination),
        });
      }

      return reply.code(200).send({
        supplier: 'flight',
        items: searchFlights(
          destination,
          checkIn ?? DEFAULT_CHECK_IN,
          checkOut ?? DEFAULT_CHECK_OUT,
        ),
      });
    });

    app.post(`${prefix}/hold`, async (request, reply) => {
      if (!(await requireSupplierKey(supplier, request, reply))) {
        return reply;
      }

      const parsed = holdBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Bad Request',
          details: parsed.error.flatten(),
        });
      }

      if (!(await applyFaults(supplier, 'hold', reply))) {
        return reply;
      }

      if (!itemExists(parsed.data.itemId)) {
        return reply.code(404).send({
          error: 'Not Found',
          message: `Unknown ${supplier} item`,
          itemId: parsed.data.itemId,
        });
      }

      const holdId = `${idPrefix}-hold-${randomUUID()}`;
      const supplierRef = `${refPrefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
      const expiresAt = new Date(Date.now() + HOLD_TTL_MS).toISOString();

      const record: HoldRecord = {
        holdId,
        supplier,
        itemId: parsed.data.itemId,
        checkIn: parsed.data.checkIn,
        checkOut: parsed.data.checkOut,
        guestName: parsed.data.guestName,
        status: 'HELD',
        supplierRef,
        expiresAt,
      };
      holds[supplier].set(holdId, record);

      return reply.code(201).send({
        holdId,
        status: record.status,
        supplierRef,
        expiresAt,
      });
    });

    app.post(`${prefix}/confirm`, async (request, reply) => {
      if (!(await requireSupplierKey(supplier, request, reply))) {
        return reply;
      }

      const parsed = holdIdBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Bad Request',
          details: parsed.error.flatten(),
        });
      }

      if (!(await applyFaults(supplier, 'confirm', reply))) {
        return reply;
      }

      const record = holds[supplier].get(parsed.data.holdId);
      if (!record) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'Hold not found',
          holdId: parsed.data.holdId,
        });
      }

      if (record.status === 'CANCELLED') {
        return reply.code(409).send({
          error: 'Conflict',
          message: 'Cannot confirm a cancelled hold',
          holdId: record.holdId,
        });
      }

      record.status = 'CONFIRMED';
      return reply.code(200).send({
        holdId: record.holdId,
        status: record.status,
        supplierRef: record.supplierRef,
      });
    });

    app.post(`${prefix}/cancel`, async (request, reply) => {
      if (!(await requireSupplierKey(supplier, request, reply))) {
        return reply;
      }

      const parsed = holdIdBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Bad Request',
          details: parsed.error.flatten(),
        });
      }

      if (!(await applyFaults(supplier, 'cancel', reply))) {
        return reply;
      }

      const record = holds[supplier].get(parsed.data.holdId);
      if (!record) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'Hold not found',
          holdId: parsed.data.holdId,
        });
      }

      record.status = 'CANCELLED';
      return reply.code(200).send({
        holdId: record.holdId,
        status: record.status,
        supplierRef: record.supplierRef,
      });
    });
  }

  registerSupplierRoutes(
    'hotel',
    '/hotels',
    'HTL',
    'htl',
    (id) => findHotelById(id) !== undefined,
  );
  registerSupplierRoutes(
    'flight',
    '/flights',
    'FLT',
    'flt',
    (id) => findFlightById(id) !== undefined,
  );

  app.get('/admin/faults', async (_request, reply) => {
    return reply.code(200).send(cloneFaultConfig(activeFaults));
  });

  app.post('/admin/faults', async (request, reply) => {
    const parsed = faultConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Bad Request',
        details: parsed.error.flatten(),
      });
    }

    const next = parsed.data;
    if (next.hotel === undefined && next.flight === undefined) {
      activeFaults = {};
      return reply.code(200).send({});
    }

    const updated: SupplierFaultConfig = cloneFaultConfig(activeFaults);
    if (next.hotel !== undefined) {
      const hotelProfile = cloneFaultProfile(next.hotel);
      if (hotelProfile && Object.keys(hotelProfile).length > 0) {
        updated.hotel = hotelProfile;
      } else {
        delete updated.hotel;
      }
    }
    if (next.flight !== undefined) {
      const flightProfile = cloneFaultProfile(next.flight);
      if (flightProfile && Object.keys(flightProfile).length > 0) {
        updated.flight = flightProfile;
      } else {
        delete updated.flight;
      }
    }

    activeFaults = updated;
    return reply.code(200).send(cloneFaultConfig(activeFaults));
  });

  app.delete('/admin/faults', async (_request, reply) => {
    activeFaults = {};
    return reply.code(200).send({});
  });

  return app;
}
