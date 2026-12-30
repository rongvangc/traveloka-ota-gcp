import { Counter, Gauge, Histogram, Registry } from 'prom-client';
import { z } from 'zod';
import type { SecretCacheClient } from '@ota/shared';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  circuitStateToGaugeValue,
  type CircuitBreakerOptions,
} from './circuit-breaker';

export type SupplierName = 'hotel' | 'flight';

export type SupplierOutcome =
  | 'success'
  | 'error'
  | 'timeout'
  | 'auth_error'
  | 'malformed_response'
  | 'circuit_open';

export interface HotelItem {
  id: string;
  name: string;
  destination: string;
  pricePerNightVnd: number;
  currency: 'VND';
  availableRooms: number;
}

export interface FlightItem {
  id: string;
  airline: string;
  flightNumber: string;
  destination: string;
  departDate: string;
  returnDate: string;
  priceVnd: number;
  currency: 'VND';
  seatsAvailable: number;
}

export interface SupplierSearchParams {
  destination: string;
  checkIn: string;
  checkOut: string;
}

export interface SupplierClientLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

export interface SupplierClientOptions {
  supplierBaseUrl: string;
  secrets: Pick<SecretCacheClient, 'getSecret' | 'invalidate'>;
  registry: Registry;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  circuitBreakerOptions?: Omit<CircuitBreakerOptions, 'onStateChange'>;
  logger?: SupplierClientLogger;
}

export class SupplierError extends Error {
  constructor(
    public readonly supplier: SupplierName,
    public readonly outcome: Exclude<SupplierOutcome, 'success'>,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SupplierError';
  }
}

const SUPPLIER_SECRET_NAMES: Record<SupplierName, string> = {
  hotel: 'hotel-supplier-api-key',
  flight: 'flight-supplier-api-key',
};

const SUPPLIER_SEARCH_PATHS: Record<SupplierName, string> = {
  hotel: '/hotels/search',
  flight: '/flights/search',
};

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_RETRIES = 1;
const RETRY_DELAY_MS = 20;

const hotelItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  destination: z.string().min(1),
  pricePerNightVnd: z.number().finite().positive(),
  currency: z.literal('VND'),
  availableRooms: z.number().int().nonnegative(),
});

const flightItemSchema = z.object({
  id: z.string().min(1),
  airline: z.string().min(1),
  flightNumber: z.string().min(1),
  destination: z.string().min(1),
  departDate: z.string().min(1),
  returnDate: z.string().min(1),
  priceVnd: z.number().finite().positive(),
  currency: z.literal('VND'),
  seatsAvailable: z.number().int().nonnegative(),
});

const hotelSearchResponseSchema = z.object({
  supplier: z.literal('hotel').optional(),
  items: z.array(hotelItemSchema),
});

const flightSearchResponseSchema = z.object({
  supplier: z.literal('flight').optional(),
  items: z.array(flightItemSchema),
});

interface SupplierMetrics {
  requestsTotal: Counter<'supplier' | 'outcome'>;
  requestDurationSeconds: Histogram<'supplier'>;
  circuitBreakerState: Gauge<'supplier'>;
}

function getOrCreateSupplierMetrics(registry: Registry): SupplierMetrics {
  const existingTotal = registry.getSingleMetric('ota_supplier_requests_total');
  const requestsTotal =
    existingTotal instanceof Counter
      ? (existingTotal as Counter<'supplier' | 'outcome'>)
      : new Counter({
          name: 'ota_supplier_requests_total',
          help: 'Total outbound supplier search requests by outcome',
          labelNames: ['supplier', 'outcome'] as const,
          registers: [registry],
        });

  const existingDuration = registry.getSingleMetric(
    'ota_supplier_request_duration_seconds',
  );
  const requestDurationSeconds =
    existingDuration instanceof Histogram
      ? (existingDuration as Histogram<'supplier'>)
      : new Histogram({
          name: 'ota_supplier_request_duration_seconds',
          help: 'Outbound supplier search request latency in seconds',
          labelNames: ['supplier'] as const,
          buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
          registers: [registry],
        });

  const existingState = registry.getSingleMetric('ota_circuit_breaker_state');
  const circuitBreakerState =
    existingState instanceof Gauge
      ? (existingState as Gauge<'supplier'>)
      : new Gauge({
          name: 'ota_circuit_breaker_state',
          help: 'Circuit breaker state per supplier (0=closed, 1=half_open, 2=open)',
          labelNames: ['supplier'] as const,
          registers: [registry],
        });

  return { requestsTotal, requestDurationSeconds, circuitBreakerState };
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

export class SupplierClient {
  private readonly baseUrl: string;
  private readonly secrets: Pick<SecretCacheClient, 'getSecret' | 'invalidate'>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly logger?: SupplierClientLogger;
  private readonly metrics: SupplierMetrics;
  private readonly breakers: Record<SupplierName, CircuitBreaker>;

  constructor(options: SupplierClientOptions) {
    this.baseUrl = options.supplierBaseUrl.replace(/\/+$/, '');
    this.secrets = options.secrets;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.logger = options.logger;
    this.metrics = getOrCreateSupplierMetrics(options.registry);

    const createBreaker = (supplier: SupplierName) => {
      this.metrics.circuitBreakerState.set({ supplier }, 0);
      return new CircuitBreaker({
        ...options.circuitBreakerOptions,
        onStateChange: (state) => {
          this.metrics.circuitBreakerState.set(
            { supplier },
            circuitStateToGaugeValue(state),
          );
          this.logger?.warn(
            { supplier, state },
            'Supplier circuit breaker state changed',
          );
        },
      });
    };

    this.breakers = {
      hotel: createBreaker('hotel'),
      flight: createBreaker('flight'),
    };
  }

  async searchHotels(params: SupplierSearchParams): Promise<HotelItem[]> {
    return this.executeSearch('hotel', params, hotelSearchResponseSchema);
  }

  async searchFlights(params: SupplierSearchParams): Promise<FlightItem[]> {
    return this.executeSearch('flight', params, flightSearchResponseSchema);
  }

  private async executeSearch<T>(
    supplier: SupplierName,
    params: SupplierSearchParams,
    schema: z.ZodType<{ items: T[] }>,
  ): Promise<T[]> {
    const breaker = this.breakers[supplier];
    const searchParams = new URLSearchParams({
      destination: params.destination,
      checkIn: params.checkIn,
      checkOut: params.checkOut,
    });
    const url = `${this.baseUrl}${SUPPLIER_SEARCH_PATHS[supplier]}?${searchParams.toString()}`;
    const secretName = SUPPLIER_SECRET_NAMES[supplier];

    try {
      const items = await breaker.execute(async () => {
        const startedNs = process.hrtime.bigint();
        try {
          return await this.fetchWithResilience(supplier, url, secretName, schema);
        } finally {
          const elapsedSeconds = Number(process.hrtime.bigint() - startedNs) / 1e9;
          this.metrics.requestDurationSeconds.observe({ supplier }, elapsedSeconds);
        }
      });

      this.metrics.requestsTotal.inc({ supplier, outcome: 'success' });
      return items;
    } catch (err) {
      if (err instanceof CircuitBreakerOpenError) {
        this.metrics.requestsTotal.inc({ supplier, outcome: 'circuit_open' });
        throw new SupplierError(supplier, 'circuit_open', err.message, { cause: err });
      }
      if (err instanceof SupplierError) {
        this.metrics.requestsTotal.inc({ supplier, outcome: err.outcome });
        throw err;
      }
      this.metrics.requestsTotal.inc({ supplier, outcome: 'error' });
      const message = err instanceof Error ? err.message : String(err);
      throw new SupplierError(supplier, 'error', message, { cause: err });
    }
  }

  private async fetchWithResilience<T>(
    supplier: SupplierName,
    url: string,
    secretName: string,
    schema: z.ZodType<{ items: T[] }>,
  ): Promise<T[]> {
    let keyRefreshed = false;
    let retriesUsed = 0;

    for (;;) {
      let apiKey: string;
      try {
        apiKey = await this.secrets.getSecret(secretName);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new SupplierError(
          supplier,
          'error',
          `Failed to load supplier secret '${secretName}': ${message}`,
          { cause: err },
        );
      }

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            'X-Supplier-Key': apiKey,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (isTimeoutError(err)) {
          throw new SupplierError(
            supplier,
            'timeout',
            `Supplier '${supplier}' request timed out after ${this.timeoutMs}ms`,
            { cause: err },
          );
        }

        if (retriesUsed < this.maxRetries) {
          retriesUsed += 1;
          this.logger?.warn(
            { supplier, retriesUsed, err },
            'Retrying supplier request after network error',
          );
          await sleep(RETRY_DELAY_MS * retriesUsed);
          continue;
        }

        const message = err instanceof Error ? err.message : String(err);
        throw new SupplierError(
          supplier,
          'error',
          `Supplier '${supplier}' request failed: ${message}`,
          { cause: err },
        );
      }

      if (response.status === 401) {
        await cancelResponseBody(response);
        if (!keyRefreshed) {
          keyRefreshed = true;
          this.logger?.warn(
            { supplier, secretName },
            'Supplier returned 401; invalidating secret cache and retrying once',
          );
          this.secrets.invalidate(secretName);
          continue;
        }
        throw new SupplierError(
          supplier,
          'auth_error',
          `Supplier '${supplier}' rejected refreshed credentials (401)`,
        );
      }

      if (response.status >= 500) {
        await cancelResponseBody(response);
        if (retriesUsed < this.maxRetries) {
          retriesUsed += 1;
          this.logger?.warn(
            { supplier, status: response.status, retriesUsed },
            'Retrying supplier request after transient 5xx response',
          );
          await sleep(RETRY_DELAY_MS * retriesUsed);
          continue;
        }
        throw new SupplierError(
          supplier,
          'error',
          `Supplier '${supplier}' returned HTTP ${response.status}`,
        );
      }

      if (!response.ok) {
        await cancelResponseBody(response);
        throw new SupplierError(
          supplier,
          'error',
          `Supplier '${supplier}' returned HTTP ${response.status}`,
        );
      }

      let rawText: string;
      try {
        rawText = await response.text();
      } catch (err) {
        if (isTimeoutError(err)) {
          throw new SupplierError(
            supplier,
            'timeout',
            `Supplier '${supplier}' response body timed out after ${this.timeoutMs}ms`,
            { cause: err },
          );
        }
        throw new SupplierError(
          supplier,
          'malformed_response',
          `Failed reading response body from supplier '${supplier}'`,
          { cause: err },
        );
      }

      let json: unknown;
      try {
        json = JSON.parse(rawText);
      } catch (err) {
        throw new SupplierError(
          supplier,
          'malformed_response',
          `Supplier '${supplier}' returned invalid JSON`,
          { cause: err },
        );
      }

      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        throw new SupplierError(
          supplier,
          'malformed_response',
          `Supplier '${supplier}' returned unexpected response shape`,
        );
      }

      return parsed.data.items;
    }
  }
}
