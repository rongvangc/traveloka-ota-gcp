export type CircuitState = 'closed' | 'half_open' | 'open';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
  onStateChange?: (state: CircuitState) => void;
}

export class CircuitBreakerOpenError extends Error {
  constructor(message = 'Circuit breaker is open') {
    super(message);
    this.name = 'CircuitBreakerOpenError';
  }
}

export function circuitStateToGaugeValue(state: CircuitState): 0 | 1 | 2 {
  switch (state) {
    case 'closed':
      return 0;
    case 'half_open':
      return 1;
    case 'open':
      return 2;
  }
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onStateChange?: (state: CircuitState) => void;

  private state: CircuitState = 'closed';
  private epoch = 0;
  private consecutiveFailures = 0;
  private openedAt?: number;
  private halfOpenInFlight = false;

  constructor(options: CircuitBreakerOptions = {}) {
    const threshold = options.failureThreshold ?? 5;
    const cooldownMs = options.cooldownMs ?? 15_000;

    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new Error(`Invalid failureThreshold: ${threshold}`);
    }
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new Error(`Invalid cooldownMs: ${cooldownMs}`);
    }

    this.failureThreshold = threshold;
    this.cooldownMs = cooldownMs;
    this.now = options.now ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
  }

  getState(): CircuitState {
    this.syncState();
    return this.state;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.syncState();

    if (this.state === 'open') {
      throw new CircuitBreakerOpenError();
    }

    const isHalfOpenProbe = this.state === 'half_open';
    if (isHalfOpenProbe) {
      if (this.halfOpenInFlight) {
        throw new CircuitBreakerOpenError('Circuit breaker half-open probe in flight');
      }
      this.halfOpenInFlight = true;
    }

    const callEpoch = this.epoch;
    try {
      const result = await fn();
      this.recordSuccess(callEpoch);
      return result;
    } catch (err) {
      this.recordFailure(callEpoch, isHalfOpenProbe);
      throw err;
    }
  }

  private syncState(): void {
    if (
      this.state === 'open' &&
      this.openedAt !== undefined &&
      this.now() - this.openedAt >= this.cooldownMs
    ) {
      this.halfOpenInFlight = false;
      this.transitionTo('half_open');
    }
  }

  private recordSuccess(callEpoch: number): void {
    if (callEpoch !== this.epoch) {
      return;
    }
    this.consecutiveFailures = 0;
    this.openedAt = undefined;
    this.halfOpenInFlight = false;
    this.transitionTo('closed');
  }

  private recordFailure(callEpoch: number, wasHalfOpenProbe: boolean): void {
    if (callEpoch !== this.epoch) {
      return;
    }
    this.halfOpenInFlight = false;
    if (wasHalfOpenProbe) {
      this.openedAt = this.now();
      this.transitionTo('open');
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openedAt = this.now();
      this.transitionTo('open');
    }
  }

  private transitionTo(next: CircuitState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    this.epoch += 1;
    this.onStateChange?.(next);
  }
}
