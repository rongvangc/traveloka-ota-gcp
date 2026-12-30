import { flociFetchJson, type GcpConfig } from './config';

export interface EnqueueBookingExpiryParams {
  bookingId: string;
  targetUrl: string;
  delaySeconds: number;
}

export interface TasksClient {
  enqueueBookingExpiry(params: EnqueueBookingExpiryParams): Promise<{ taskName: string }>;
}

interface CreateTaskResponse {
  name?: string;
}

/**
 * Cloud Tasks REST adapter. Calls the real Cloud Tasks v2 API so control-plane
 * queues and tasks match GCP. Note: on floci-gcp 0.16.0, delayed HTTP callback
 * dispatch is STUB (verified in docs/floci-compatibility.md); booking-service
 * supplements this with an in-process timer and Cloud Scheduler reconciler.
 */
export function createTasksClient(config: GcpConfig, authToken: string): TasksClient {
  const queueTasksUrl = `${config.flociEndpoint}/v2/projects/${encodeURIComponent(config.projectId)}/locations/${encodeURIComponent(config.location)}/queues/${encodeURIComponent(config.tasksQueue)}/tasks`;

  return {
    async enqueueBookingExpiry(
      params: EnqueueBookingExpiryParams,
    ): Promise<{ taskName: string }> {
      const now = Date.now();
      const scheduleTime = new Date(now + params.delaySeconds * 1000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');

      const bodyB64 = Buffer.from(
        JSON.stringify({
          bookingId: params.bookingId,
          scheduledAt: new Date(now).toISOString(),
        }),
        'utf8',
      ).toString('base64');

      const resp = await flociFetchJson<CreateTaskResponse>(queueTasksUrl, authToken, {
        method: 'POST',
        body: {
          task: {
            scheduleTime,
            httpRequest: {
              httpMethod: 'POST',
              url: params.targetUrl,
              headers: { 'Content-Type': 'application/json' },
              body: bodyB64,
            },
          },
        },
      });

      if (typeof resp.name !== 'string' || resp.name.length === 0) {
        throw new Error('Cloud Tasks createTask response missing task name');
      }

      return { taskName: resp.name };
    },
  };
}
