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
});
