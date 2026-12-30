import { flociFetchJson, type GcpConfig } from './config';

export interface AuditLogClient {
  writeBookingAudit(entry: Record<string, unknown>): Promise<void>;
}

/**
 * Cloud Logging REST adapter targeting floci-gcp 0.16.0. Entries written here
 * are actively exported to GCS when a matching Log Sink is configured
 * (verified live in docs/floci-compatibility.md).
 */
export function createAuditLogClient(
  config: GcpConfig,
  authToken: string,
): AuditLogClient {
  const writeUrl = `${config.flociEndpoint}/v2/entries:write`;
  const logName = `projects/${config.projectId}/logs/ota-booking-audit`;

  return {
    async writeBookingAudit(entry: Record<string, unknown>): Promise<void> {
      await flociFetchJson<Record<string, unknown>>(writeUrl, authToken, {
        method: 'POST',
        body: {
          logName,
          resource: {
            type: 'global',
            labels: {
              project_id: config.projectId,
            },
          },
          entries: [
            {
              severity: 'INFO',
              timestamp: new Date().toISOString(),
              jsonPayload: entry,
            },
          ],
        },
      });
    },
  };
}
