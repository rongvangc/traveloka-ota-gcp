import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { Registry, collectDefaultMetrics } from 'prom-client';

export interface TelemetryHandle {
  registry: Registry;
  shutdown: () => Promise<void>;
}

/**
 * Initializes Prometheus default metrics and OpenTelemetry NodeSDK for a service.
 * Only attaches an OTLP HTTP trace exporter when OTEL_EXPORTER_OTLP_ENDPOINT or
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is configured, avoiding noisy connection
 * errors during local unit/integration runs without a collector.
 */
export function initTelemetry(serviceName: string): TelemetryHandle {
  const registry = new Registry();
  registry.setDefaultLabels({ service: serviceName });
  collectDefaultMetrics({ register: registry });

  const otlpEndpoint =
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  const traceExporter = otlpEndpoint
    ? new OTLPTraceExporter({
        url: otlpEndpoint.endsWith('/v1/traces')
          ? otlpEndpoint
          : `${otlpEndpoint.replace(/\/+$/, '')}/v1/traces`,
      })
    : undefined;

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
    }),
    traceExporter,
    instrumentations: [new HttpInstrumentation()],
  });

  sdk.start();

  let shutDown = false;
  const shutdown = async (): Promise<void> => {
    if (shutDown) {
      return;
    }
    shutDown = true;
    await sdk.shutdown();
  };

  return { registry, shutdown };
}
