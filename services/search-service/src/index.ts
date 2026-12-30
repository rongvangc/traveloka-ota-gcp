import { initTelemetry } from '@ota/shared/telemetry';

async function main(): Promise<void> {
  // Initialize OpenTelemetry before importing Fastify/shared clients so HTTP instrumentation hooks cleanly.
  const telemetry = initTelemetry('search-service');
  const [{ createGcpClients }, { buildSearchApp, createFirestoreOfferStore }] =
    await Promise.all([import('@ota/shared'), import('./app')]);

  const rawPort = process.env.PORT ?? '3001';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    await telemetry.shutdown();
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }

  const gcp = createGcpClients();
  const supplierBaseUrl = process.env.SUPPLIER_BASE_URL ?? 'http://localhost:4000';

  const app = buildSearchApp({
    supplierBaseUrl,
    offerStore: createFirestoreOfferStore(gcp.firestore),
    secrets: gcp.secrets,
    registry: telemetry.registry,
  });

  app.addHook('onClose', async () => {
    try {
      await gcp.firestore.terminate();
    } finally {
      await telemetry.shutdown();
    }
  });

  try {
    await app.listen({ port, host: '0.0.0.0' });
  } catch (err) {
    app.log.error({ err }, 'Failed to start search-service');
    await app.close();
    throw err;
  }
}

void main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
