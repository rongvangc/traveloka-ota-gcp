import { initTelemetry } from '@ota/shared/telemetry';

async function main(): Promise<void> {
  // Initialize OpenTelemetry before importing Fastify/shared clients or processor.
  const telemetry = initTelemetry('fulfillment-service');

  let cleanupResources: (() => Promise<void>) | undefined;
  try {
    const [
      { createGcpClients, createServiceApp },
      { createFirestoreFulfillmentStore, createFulfillmentProcessor },
    ] = await Promise.all([import('@ota/shared'), import('./processor')]);

    const rawPort = process.env.PORT ?? '3003';
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid PORT value: ${rawPort}`);
    }

    const rawSignedUrlTtl = process.env.VOUCHER_SIGNED_URL_TTL_SECONDS ?? '3600';
    const signedUrlTtlSeconds = Number(rawSignedUrlTtl);
    if (!Number.isFinite(signedUrlTtlSeconds) || signedUrlTtlSeconds <= 0) {
      throw new Error(
        `Invalid VOUCHER_SIGNED_URL_TTL_SECONDS value: ${rawSignedUrlTtl}`,
      );
    }

    const subscriptionName =
      process.env.PUBSUB_FULFILLMENT_SUB ||
      process.env.FULFILLMENT_SUB ||
      'booking-events-fulfillment';

    const gcp = createGcpClients();
    const inFlight = new Set<Promise<void>>();
    const drainTimeoutMs = 10_000;
    let ready = false;
    let subscriber: { close: () => Promise<void> } | undefined;

    const app = createServiceApp({
      serviceName: 'fulfillment-service',
      readinessCheck: async () => ready,
      registry: telemetry.registry,
    });

    let cleaned = false;
    cleanupResources = async () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      ready = false;

      if (subscriber) {
        try {
          await subscriber.close();
        } catch (err) {
          app.log.error({ err }, 'Error closing Pub/Sub subscriber');
        }
      }
      if (inFlight.size > 0) {
        app.log.info(
          { inFlightCount: inFlight.size },
          'Draining in-flight fulfillment messages before closing GCP clients',
        );
        let drainTimer: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<'timeout'>((resolve) => {
          drainTimer = setTimeout(() => resolve('timeout'), drainTimeoutMs);
          drainTimer.unref?.();
        });
        const outcome = await Promise.race([
          Promise.allSettled(Array.from(inFlight)).then(() => 'drained' as const),
          timeoutPromise,
        ]);
        if (drainTimer) {
          clearTimeout(drainTimer);
        }
        if (outcome === 'timeout' && inFlight.size > 0) {
          app.log.warn(
            { remainingCount: inFlight.size, timeoutMs: drainTimeoutMs },
            'Timed out waiting for in-flight fulfillment messages to drain',
          );
        }
      }
      try {
        await gcp.pubsub.raw.close();
      } catch (err) {
        app.log.error({ err }, 'Error closing Pub/Sub client');
      }
      try {
        await gcp.firestore.terminate();
      } catch (err) {
        app.log.error({ err }, 'Error terminating Firestore client');
      }
      await telemetry.shutdown();
    };

    app.addHook('onClose', async () => {
      await cleanupResources?.();
    });

    const processor = createFulfillmentProcessor({
      bookingStore: createFirestoreFulfillmentStore(gcp.firestore),
      kms: gcp.kms,
      storage: gcp.storage,
      auditLog: gcp.auditLog,
      registry: telemetry.registry,
      logger: app.log,
      now: () => new Date(),
      signedUrlTtlSeconds,
    });

    subscriber = gcp.pubsub.subscribeBookingEvents(
      subscriptionName,
      (msg) => {
        const task = processor.handleMessage(msg).finally(() => {
          inFlight.delete(task);
        });
        inFlight.add(task);
        return task;
      },
      (err) => {
        app.log.error({ err, subscriptionName }, 'Pub/Sub subscription error');
      },
    );
    ready = true;

    try {
      await app.listen({ port, host: '0.0.0.0' });
      app.log.info({ port, subscriptionName }, 'fulfillment-service listening');
    } catch (err) {
      app.log.error({ err }, 'Failed to start fulfillment-service');
      await app.close();
      throw err;
    }
  } catch (err) {
    if (cleanupResources) {
      await cleanupResources();
    } else {
      await telemetry.shutdown();
    }
    throw err;
  }
}

void main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
