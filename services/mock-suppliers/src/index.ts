import { initTelemetry } from '@ota/shared/telemetry';

async function main(): Promise<void> {
  // Initialize OpenTelemetry before loading Fastify so HTTP instrumentation hooks cleanly.
  const telemetry = initTelemetry('mock-suppliers');
  const { buildSuppliersApp } = await import('./app');

  const rawPort = process.env.PORT ?? '4000';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    await telemetry.shutdown();
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }

  const app = buildSuppliersApp({ registry: telemetry.registry });
  app.addHook('onClose', async () => {
    await telemetry.shutdown();
  });

  try {
    await app.listen({ port, host: '0.0.0.0' });
  } catch (err) {
    app.log.error({ err }, 'Failed to start mock-suppliers');
    await app.close();
    throw err;
  }
}

void main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
