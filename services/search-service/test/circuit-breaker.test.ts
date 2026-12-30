import { describe, expect, it, vi } from 'vitest';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  circuitStateToGaugeValue,
  type CircuitState,
} from '../src/circuit-breaker';

describe('CircuitBreaker', () => {
  it('opens circuit after threshold consecutive failures and short-circuits subsequent calls', async () => {
    const transitions: CircuitState[] = [];
    let currentTime = 1_000;
    const breaker = new CircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 5_000,
      now: () => currentTime,
      onStateChange: (state) => transitions.push(state),
    });

    expect(breaker.getState()).toBe('closed');
    expect(circuitStateToGaugeValue('closed')).toBe(0);

    const failingOp = vi.fn(async () => {
      throw new Error('supplier down');
    });

    await expect(breaker.execute(failingOp)).rejects.toThrow('supplier down');
    expect(breaker.getState()).toBe('closed');
    await expect(breaker.execute(failingOp)).rejects.toThrow('supplier down');
    expect(breaker.getState()).toBe('closed');
    await expect(breaker.execute(failingOp)).rejects.toThrow('supplier down');

    expect(breaker.getState()).toBe('open');
    expect(circuitStateToGaugeValue('open')).toBe(2);
    expect(transitions).toEqual(['open']);
    expect(failingOp).toHaveBeenCalledTimes(3);

    const shortCircuitedOp = vi.fn(async () => 'should not run');
    await expect(breaker.execute(shortCircuitedOp)).rejects.toBeInstanceOf(
      CircuitBreakerOpenError,
    );
    expect(shortCircuitedOp).not.toHaveBeenCalled();
  });

  it('resets consecutive failure count after a successful call', async () => {
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 5_000,
    });

    await expect(
      breaker.execute(async () => {
        throw new Error('transient');
      }),
    ).rejects.toThrow('transient');
    expect(await breaker.execute(async () => 'ok')).toBe('ok');
    await expect(
      breaker.execute(async () => {
        throw new Error('transient again');
      }),
    ).rejects.toThrow('transient again');

    expect(breaker.getState()).toBe('closed');
  });

  it('transitions to half-open after cooldown and closes on successful probe', async () => {
    const transitions: CircuitState[] = [];
    let currentTime = 10_000;
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 5_000,
      now: () => currentTime,
      onStateChange: (state) => transitions.push(state),
    });

    for (let i = 0; i < 2; i += 1) {
      await expect(
        breaker.execute(async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
    }
    expect(breaker.getState()).toBe('open');

    // Before cooldown elapses, still open.
    currentTime = 14_999;
    expect(breaker.getState()).toBe('open');

    // At cooldown boundary, transitions to half-open.
    currentTime = 15_000;
    expect(breaker.getState()).toBe('half_open');
    expect(circuitStateToGaugeValue('half_open')).toBe(1);

    const result = await breaker.execute(async () => 'recovered');
    expect(result).toBe('recovered');
    expect(breaker.getState()).toBe('closed');
    expect(transitions).toEqual(['open', 'half_open', 'closed']);
  });

  it('re-opens circuit if half-open probe fails', async () => {
    const transitions: CircuitState[] = [];
    let currentTime = 20_000;
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 3_000,
      now: () => currentTime,
      onStateChange: (state) => transitions.push(state),
    });

    for (let i = 0; i < 2; i += 1) {
      await expect(
        breaker.execute(async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow('fail');
    }
    expect(breaker.getState()).toBe('open');

    currentTime = 23_000;
    await expect(
      breaker.execute(async () => {
        throw new Error('probe failed');
      }),
    ).rejects.toThrow('probe failed');

    expect(breaker.getState()).toBe('open');
    expect(transitions).toEqual(['open', 'half_open', 'open']);

    // Cooldown restarts from the failed probe timestamp (23_000).
    currentTime = 25_999;
    expect(breaker.getState()).toBe('open');
    await expect(breaker.execute(async () => 'nope')).rejects.toBeInstanceOf(
      CircuitBreakerOpenError,
    );

    currentTime = 26_000;
    expect(breaker.getState()).toBe('half_open');
  });

  it('ignores stale in-flight settlements after breaker transitions to open or half-open', async () => {
    function createDeferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    let currentTime = 1_000;
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 5_000,
      now: () => currentTime,
    });

    const staleSuccess = createDeferred<string>();
    const staleFailure = createDeferred<string>();
    const staleDuringHalfOpen = createDeferred<string>();

    const pSuccess = breaker.execute(() => staleSuccess.promise);
    const pFailure = breaker.execute(() => staleFailure.promise);
    const pDuringHalfOpen = breaker.execute(() => staleDuringHalfOpen.promise);

    // Two fast failures open the breaker at t=1_000 (cooldown expires at t=6_000).
    for (let i = 0; i < 2; i += 1) {
      await expect(
        breaker.execute(async () => {
          throw new Error('fast fail');
        }),
      ).rejects.toThrow('fast fail');
    }
    expect(breaker.getState()).toBe('open');

    // Stale success must not close the open breaker.
    staleSuccess.resolve('late ok');
    await expect(pSuccess).resolves.toBe('late ok');
    expect(breaker.getState()).toBe('open');

    // Stale failure at t=4_000 must not extend openedAt past t=1_000.
    currentTime = 4_000;
    staleFailure.reject(new Error('late fail'));
    await expect(pFailure).rejects.toThrow('late fail');
    expect(breaker.getState()).toBe('open');

    // Cooldown still expires at t=6_000 (not t=9_000).
    currentTime = 6_000;
    expect(breaker.getState()).toBe('half_open');

    // Start the single legitimate half-open probe.
    const probe = createDeferred<string>();
    const pProbe = breaker.execute(() => probe.promise);

    // Stale settlement from the old closed epoch must not close, re-open, or clear halfOpenInFlight.
    staleDuringHalfOpen.resolve('very late ok');
    await expect(pDuringHalfOpen).resolves.toBe('very late ok');
    expect(breaker.getState()).toBe('half_open');

    await expect(breaker.execute(async () => 'concurrent')).rejects.toBeInstanceOf(
      CircuitBreakerOpenError,
    );

    // Legitimate half-open probe closes the breaker when it resolves.
    probe.resolve('probe ok');
    await expect(pProbe).resolves.toBe('probe ok');
    expect(breaker.getState()).toBe('closed');
  });
});
