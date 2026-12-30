import { Firestore } from '@google-cloud/firestore';
import type { GcpConfig } from './config';

/**
 * Creates a @google-cloud/firestore client configured for floci-gcp's gRPC-only
 * Firestore endpoint (HTTP/2 on port 4588; REST returns 404 per docs/floci-compatibility.md).
 */
export function createFirestoreClient(config: GcpConfig): Firestore {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    process.env.FIRESTORE_EMULATOR_HOST = config.flociHostPort;
  }

  return new Firestore({
    projectId: config.projectId,
    host: config.flociHostPort,
    ssl: false,
  });
}

export { Firestore };
