import type { FastifyInstance } from 'fastify';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export interface ServiceAppOptions {
  serviceName: string;
  readinessCheck: () => Promise<boolean>;
  registry?: Registry;
}

function getOrCreateHttpMetrics(registry: Registry) {
  const existingCounter = registry.getSingleMetric('http_requests_total');
  const requestsTotal =
    existingCounter instanceof Counter
      ? existingCounter
      : new Counter({
          name: 'http_requests_total',
          help: 'Total HTTP requests processed',
          labelNames: ['method', 'route', 'status_code'] as const,
          registers: [registry],
        });

  const existingHistogram = registry.getSingleMetric('http_request_duration_seconds');
  const requestDuration =
    existingHistogram instanceof Histogram
      ? existingHistogram
      : new Histogram({
          name: 'http_request_duration_seconds',
          help: 'HTTP request latency in seconds',
          labelNames: ['method', 'route', 'status_code'] as const,
          buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
          registers: [registry],
        });

  return { requestsTotal, requestDuration };
}

/**
 * Builds a Fastify 5 service instance with Pino JSON logging, /healthz,
 * /readyz, Prometheus /metrics, basic HTTP metrics, and clean SIGTERM/SIGINT
 * shutdown hooks that are removed when the app closes.
 */
export function createServiceApp(opts: ServiceAppOptions): FastifyInstance {
  const registry = opts.registry ?? new Registry();
  if (!opts.registry) {
    registry.setDefaultLabels({ service: opts.serviceName });
    collectDefaultMetrics({ register: registry });
  }
  const { requestsTotal, requestDuration } = getOrCreateHttpMetrics(registry);

  // Lazily require fastify so importing @ota/shared does not load http/https
  // before initTelemetry() registers OpenTelemetry HttpInstrumentation.
  const fastifyMod = require('fastify') as
    | typeof import('fastify').default
    | { default: typeof import('fastify').default };
  const Fastify =
    typeof fastifyMod === 'function' ? fastifyMod : fastifyMod.default;

  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      base: { service: opts.serviceName },
      redact: {
        paths: ['req.headers.authorization', 'authorization', 'passport'],
        censor: '[REDACTED]',
      },
    },
  });

  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions?.url ?? 'unmatched';
    if (route === '/metrics') {
      return;
    }
    const labels = {
      method: request.method,
      route,
      status_code: String(reply.statusCode),
    };
    requestsTotal.inc(labels);
    requestDuration.observe(labels, reply.elapsedTime / 1000);
  });

  app.get('/healthz', async () => {
    return { status: 'ok', service: opts.serviceName };
  });

  app.get('/readyz', async (_request, reply) => {
    try {
      const ready = await opts.readinessCheck();
      if (ready) {
        return reply.code(200).send({ status: 'ready', service: opts.serviceName });
      }
      return reply.code(503).send({ status: 'not_ready', service: opts.serviceName });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      app.log.warn({ err }, 'Readiness check failed');
      return reply
        .code(503)
        .send({ status: 'not_ready', service: opts.serviceName, error: message });
    }
  });

  app.get('/metrics', async (_request, reply) => {
    reply.header('Content-Type', registry.contentType);
    return reply.send(await registry.metrics());
  });

  let closing = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (closing) {
      return;
    }
    closing = true;
    app.log.info({ signal }, 'Shutting down service gracefully');
    void app.close().catch((err: unknown) => {
      app.log.error({ err, signal }, 'Error during graceful shutdown');
    });
  };

  const handleSigterm = () => onSignal('SIGTERM');
  const handleSigint = () => onSignal('SIGINT');

  process.on('SIGTERM', handleSigterm);
  process.on('SIGINT', handleSigint);

  app.addHook('onClose', async () => {
    process.removeListener('SIGTERM', handleSigterm);
    process.removeListener('SIGINT', handleSigint);
  });

  return app;
}
