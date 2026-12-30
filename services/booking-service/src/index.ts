import { initTelemetry } from '@ota/shared/telemetry';

async function main(): Promise<void> {
  // Initialize OpenTelemetry before importing Fastify/shared clients so HTTP instrumentation hooks cleanly.
  const telemetry = initTelemetry('booking-service');

  let cleanupGcp: (() => Promise<void>) | undefined;
  try {
    const [{ createGcpClients }, { buildBookingApp, createFirestoreBookingStore }] =
      await Promise.all([import('@ota/shared'), import('./app')]);

    const rawPort = process.env.PORT ?? '3002';
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid PORT value: ${rawPort}`);
    }

    const rawTtl = process.env.BOOKING_HOLD_TTL_SECONDS ?? '120';
    const holdTtlSeconds = Number(rawTtl);
    if (!Number.isFinite(holdTtlSeconds) || holdTtlSeconds <= 0) {
      throw new Error(`Invalid BOOKING_HOLD_TTL_SECONDS value: ${rawTtl}`);
    }

    const enableLocalExpiryTimer =
      (process.env.ENABLE_LOCAL_EXPIRY_TIMER ?? 'true').toLowerCase() !== 'false';
    const supplierBaseUrl =
      process.env.SUPPLIER_BASE_URL ?? 'http://localhost:4000';
    const selfBaseUrl =
      process.env.BOOKING_SERVICE_SELF_URL ?? `http://localhost:${port}`;

    const gcp = createGcpClients();
    let gcpCleaned = false;
    cleanupGcp = async () => {
      if (gcpCleaned) {
        return;
      }
      gcpCleaned = true;
      await Promise.allSettled([
        gcp.firestore.terminate(),
        gcp.pubsub.raw.close(),
      ]);
    };

    const app = buildBookingApp({
      store: createFirestoreBookingStore(gcp.firestore),
      secrets: gcp.secrets,
      kms: gcp.kms,
      pubsub: gcp.pubsub,
      tasks: gcp.tasks,
      supplierBaseUrl,
      selfBaseUrl,
      holdTtlSeconds,
      enableLocalExpiryTimer,
      registry: telemetry.registry,
    });

    app.addHook('onClose', async () => {
      try {
        await cleanupGcp?.();
      } finally {
        await telemetry.shutdown();
      }
    });

    try {
      await app.listen({ port, host: '0.0.0.0' });
    } catch (err) {
      app.log.error({ err }, 'Failed to start booking-service');
      await app.close();
      throw err;
    }
  } catch (err) {
    try {
      await cleanupGcp?.();
    } finally {
      await telemetry.shutdown();
    }
    throw err;
  }
}

void main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
