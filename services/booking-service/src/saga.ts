import { z } from 'zod';
import type {
  OfferSnapshot,
  SecretCacheClient,
  SupplierHolds,
} from '@ota/shared';

export type SupplierKind = 'hotel' | 'flight';

export interface HoldRequest {
  itemId: string;
  checkIn: string;
  checkOut: string;
  guestName: string;
}

export interface HoldResponse {
  holdId: string;
  status: string;
  supplierRef: string;
  expiresAt: string;
}

export interface ConfirmCancelResponse {
  holdId?: string;
  status: string;
  supplierRef?: string;
}

export interface SagaLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

export interface SupplierSagaClientOptions {
  supplierBaseUrl: string;
  secrets: Pick<SecretCacheClient, 'getSecret' | 'invalidate'>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: SagaLogger;
}

const SUPPLIER_SECRET_NAMES: Record<SupplierKind, string> = {
  hotel: 'hotel-supplier-api-key',
  flight: 'flight-supplier-api-key',
};

const SUPPLIER_PREFIXES: Record<SupplierKind, '/hotels' | '/flights'> = {
  hotel: '/hotels',
  flight: '/flights',
};

const DEFAULT_SUPPLIER_TIMEOUT_MS = 5_000;

const holdResponseSchema = z.object({
  holdId: z.string().min(1),
  status: z.string().min(1),
  supplierRef: z.string().min(1),
  expiresAt: z.string().min(1),
});

const confirmCancelResponseSchema = z.object({
  holdId: z.string().min(1).optional(),
  status: z.string().min(1),
  supplierRef: z.string().min(1).optional(),
});

export class SupplierCallError extends Error {
  constructor(
    public readonly supplier: SupplierKind,
    message: string,
    public readonly statusCode?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SupplierCallError';
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

export class SupplierSagaClient {
  private readonly baseUrl: string;
  private readonly secrets: Pick<SecretCacheClient, 'getSecret' | 'invalidate'>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly logger?: SagaLogger;

  constructor(options: SupplierSagaClientOptions) {
    this.baseUrl = options.supplierBaseUrl.replace(/\/+$/, '');
    this.secrets = options.secrets;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SUPPLIER_TIMEOUT_MS;
    this.logger = options.logger;
  }

  async hold(supplier: SupplierKind, payload: HoldRequest): Promise<HoldResponse> {
    return this.postJson(
      supplier,
      `${SUPPLIER_PREFIXES[supplier]}/hold`,
      payload,
      holdResponseSchema,
    );
  }

  async confirm(
    supplier: SupplierKind,
    holdId: string,
  ): Promise<ConfirmCancelResponse> {
    return this.postJson(
      supplier,
      `${SUPPLIER_PREFIXES[supplier]}/confirm`,
      { holdId },
      confirmCancelResponseSchema,
    );
  }

  async cancel(
    supplier: SupplierKind,
    holdId: string,
  ): Promise<ConfirmCancelResponse> {
    return this.postJson(
      supplier,
      `${SUPPLIER_PREFIXES[supplier]}/cancel`,
      { holdId },
      confirmCancelResponseSchema,
    );
  }

  private async postJson<T>(
    supplier: SupplierKind,
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const secretName = SUPPLIER_SECRET_NAMES[supplier];
    let keyRefreshed = false;

    for (;;) {
      let apiKey: string;
      try {
        apiKey = await this.secrets.getSecret(secretName);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new SupplierCallError(
          supplier,
          `Failed to load supplier secret '${secretName}': ${message}`,
          undefined,
          { cause: err },
        );
      }

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Supplier-Key': apiKey,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new SupplierCallError(
          supplier,
          `Supplier '${supplier}' request to ${path} failed: ${message}`,
          undefined,
          { cause: err },
        );
      }

      if (response.status === 401) {
        await cancelResponseBody(response);
        if (!keyRefreshed) {
          keyRefreshed = true;
          this.logger?.warn(
            { supplier, path, secretName },
            'Supplier returned 401; invalidating secret cache and retrying once',
          );
          this.secrets.invalidate(secretName);
          continue;
        }
        throw new SupplierCallError(
          supplier,
          `Supplier '${supplier}' rejected refreshed credentials (401)`,
          401,
        );
      }

      if (!response.ok) {
        await cancelResponseBody(response);
        throw new SupplierCallError(
          supplier,
          `Supplier '${supplier}' ${path} returned HTTP ${response.status}`,
          response.status,
        );
      }

      let rawText: string;
      try {
        rawText = await response.text();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new SupplierCallError(
          supplier,
          `Failed reading response from supplier '${supplier}': ${message}`,
          response.status,
          { cause: err },
        );
      }

      let json: unknown;
      try {
        json = JSON.parse(rawText);
      } catch (err) {
        throw new SupplierCallError(
          supplier,
          `Supplier '${supplier}' returned invalid JSON`,
          response.status,
          { cause: err },
        );
      }

      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        throw new SupplierCallError(
          supplier,
          `Supplier '${supplier}' returned unexpected response shape`,
          response.status,
        );
      }

      return parsed.data;
    }
  }
}

export type OfferItemIdsResult =
  | { ok: true; hotelItemId?: string; flightItemId?: string }
  | { ok: false; error: string };

export function extractOfferItemIds(offer: OfferSnapshot): OfferItemIdsResult {
  let hotelItemId: string | undefined;
  let flightItemId: string | undefined;

  if (offer.hotel !== undefined) {
    const id = offer.hotel.id;
    if (typeof id !== 'string' || id.trim().length === 0) {
      return { ok: false, error: 'Offer snapshot hotel component is missing a valid id' };
    }
    hotelItemId = id.trim();
  }

  if (offer.flight !== undefined) {
    const id = offer.flight.id;
    if (typeof id !== 'string' || id.trim().length === 0) {
      return { ok: false, error: 'Offer snapshot flight component is missing a valid id' };
    }
    flightItemId = id.trim();
  }

  if (!hotelItemId && !flightItemId) {
    return { ok: false, error: 'Offer snapshot contains neither hotel nor flight component' };
  }

  return { ok: true, hotelItemId, flightItemId };
}

export interface RunHoldSagaParams {
  client: SupplierSagaClient;
  offer: OfferSnapshot;
  hotelItemId?: string;
  flightItemId?: string;
  guestName: string;
  simulateFailure?: boolean;
  logger?: SagaLogger;
}

export type HoldSagaResult =
  | {
      ok: true;
      supplierHolds: SupplierHolds;
    }
  | {
      ok: false;
      status: 'FAILED_COMPENSATED' | 'COMPENSATION_FAILED';
      compensationAttempted: boolean;
      supplierHolds: SupplierHolds;
      error: string;
    };

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function compensateHotelHold(
  client: SupplierSagaClient,
  hotelHoldId: string,
  triggerError: string,
  supplierHolds: SupplierHolds,
  logger?: SagaLogger,
): Promise<Extract<HoldSagaResult, { ok: false }>> {
  try {
    await client.cancel('hotel', hotelHoldId);
    logger?.warn(
      { hotelHoldId, triggerError },
      'Compensated hotel hold after downstream saga failure',
    );
    return {
      ok: false,
      status: 'FAILED_COMPENSATED',
      compensationAttempted: true,
      supplierHolds,
      error: triggerError,
    };
  } catch (cancelErr) {
    const cancelMessage = formatError(cancelErr);
    logger?.warn(
      { hotelHoldId, triggerError, err: cancelErr },
      'Failed to compensate hotel hold during saga rollback',
    );
    return {
      ok: false,
      status: 'COMPENSATION_FAILED',
      compensationAttempted: true,
      supplierHolds,
      error: `${triggerError}; hotel hold compensation failed: ${cancelMessage}`,
    };
  }
}

export async function runHoldSaga(params: RunHoldSagaParams): Promise<HoldSagaResult> {
  const { client, offer, hotelItemId, flightItemId, guestName, simulateFailure, logger } =
    params;
  const supplierHolds: SupplierHolds = {};

  if (hotelItemId) {
    try {
      const hotelHold = await client.hold('hotel', {
        itemId: hotelItemId,
        checkIn: offer.checkIn,
        checkOut: offer.checkOut,
        guestName,
      });
      supplierHolds.hotelHoldId = hotelHold.holdId;
    } catch (err) {
      return {
        ok: false,
        status: 'FAILED_COMPENSATED',
        compensationAttempted: false,
        supplierHolds,
        error: formatError(err),
      };
    }
  }

  if (flightItemId) {
    if (simulateFailure) {
      const simErr = 'Simulated flight hold failure';
      if (supplierHolds.hotelHoldId) {
        return compensateHotelHold(
          client,
          supplierHolds.hotelHoldId,
          simErr,
          supplierHolds,
          logger,
        );
      }
      return {
        ok: false,
        status: 'FAILED_COMPENSATED',
        compensationAttempted: false,
        supplierHolds,
        error: simErr,
      };
    }

    try {
      const flightHold = await client.hold('flight', {
        itemId: flightItemId,
        checkIn: offer.checkIn,
        checkOut: offer.checkOut,
        guestName,
      });
      supplierHolds.flightHoldId = flightHold.holdId;
    } catch (err) {
      const flightError = formatError(err);
      if (supplierHolds.hotelHoldId) {
        return compensateHotelHold(
          client,
          supplierHolds.hotelHoldId,
          flightError,
          supplierHolds,
          logger,
        );
      }
      return {
        ok: false,
        status: 'FAILED_COMPENSATED',
        compensationAttempted: false,
        supplierHolds,
        error: flightError,
      };
    }
  } else if (simulateFailure) {
    const simErr = 'Simulated booking hold failure';
    if (supplierHolds.hotelHoldId) {
      return compensateHotelHold(
        client,
        supplierHolds.hotelHoldId,
        simErr,
        supplierHolds,
        logger,
      );
    }
    return {
      ok: false,
      status: 'FAILED_COMPENSATED',
      compensationAttempted: false,
      supplierHolds,
      error: simErr,
    };
  }

  return { ok: true, supplierHolds };
}

export async function confirmSupplierHolds(
  client: SupplierSagaClient,
  holds: SupplierHolds,
  onLegConfirmed?: (updatedHolds: SupplierHolds) => Promise<void>,
): Promise<SupplierHolds> {
  const updated: SupplierHolds = { ...holds };

  if (updated.hotelHoldId && !updated.hotelConfirmRef) {
    const hotelConfirm = await client.confirm('hotel', updated.hotelHoldId);
    if (!hotelConfirm.supplierRef) {
      throw new SupplierCallError(
        'hotel',
        'Supplier hotel confirm response missing supplierRef',
      );
    }
    updated.hotelConfirmRef = hotelConfirm.supplierRef;
    if (onLegConfirmed) {
      await onLegConfirmed({ ...updated });
    }
  }

  if (updated.flightHoldId && !updated.flightConfirmRef) {
    const flightConfirm = await client.confirm('flight', updated.flightHoldId);
    if (!flightConfirm.supplierRef) {
      throw new SupplierCallError(
        'flight',
        'Supplier flight confirm response missing supplierRef',
      );
    }
    updated.flightConfirmRef = flightConfirm.supplierRef;
    if (onLegConfirmed) {
      await onLegConfirmed({ ...updated });
    }
  }

  return updated;
}

export async function cancelSupplierHolds(
  client: SupplierSagaClient,
  holds: SupplierHolds,
  logger?: SagaLogger,
): Promise<{ errors: string[] }> {
  const errors: string[] = [];

  if (holds.hotelHoldId) {
    try {
      await client.cancel('hotel', holds.hotelHoldId);
    } catch (err) {
      const message = formatError(err);
      errors.push(message);
      logger?.warn(
        { supplier: 'hotel', holdId: holds.hotelHoldId, err },
        'Failed to cancel hotel hold',
      );
    }
  }

  if (holds.flightHoldId) {
    try {
      await client.cancel('flight', holds.flightHoldId);
    } catch (err) {
      const message = formatError(err);
      errors.push(message);
      logger?.warn(
        { supplier: 'flight', holdId: holds.flightHoldId, err },
        'Failed to cancel flight hold',
      );
    }
  }

  return { errors };
}
