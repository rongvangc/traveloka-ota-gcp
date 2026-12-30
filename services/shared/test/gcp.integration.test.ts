import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createGcpClients,
  type BookingEvent,
  type GcpClients,
} from '../src/index';

const FLOCI_ENDPOINT = (process.env.FLOCI_ENDPOINT || 'http://localhost:4588').replace(
  /\/+$/,
  '',
);
const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || 'floci-local';
const LOCATION = process.env.GCP_LOCATION || 'us-central1';
const AUTH_HEADERS = {
  Authorization: 'Bearer floci',
  'Content-Type': 'application/json',
};

async function flociReq(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await fetch(`${FLOCI_ENDPOINT}${path}`, {
    method,
    headers: AUTH_HEADERS,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
  }
  return { status: res.status, json, text };
}

describe('floci-gcp live integration (@ota/shared)', () => {
  const suffix = randomBytes(4).toString('hex');
  const secretName = `ota-it-secret-${suffix}`;
  const voucherBucket = `ota-it-vouchers-${suffix}`;
  const topicName = `ota-it-topic-${suffix}`;
  const subName = `ota-it-sub-${suffix}`;
  const kmsKeyRing = `ota-it-kr-${suffix}`;
  const kmsPiiKey = 'pii-key';
  const kmsSignKey = 'voucher-sign-key';
  const tasksQueue = `ota-it-queue-${suffix}`;
  const signerSaId = `ota-it-sa-${suffix}`;
  const signerSaEmail = `${signerSaId}@${PROJECT_ID}.iam.gserviceaccount.com`;
  const firestoreCol = `ota_it_bookings_${suffix}`;
  const firestoreDocId = `bk-${suffix}`;
  const uploadedObjectPath = `vouchers/${suffix}/itinerary.txt`;

  let clients: GcpClients;
  const created = {
    secret: false,
    bucket: false,
    object: false,
    topic: false,
    sub: false,
    queue: false,
    sa: false,
    firestoreDoc: false,
  };

  beforeAll(async () => {
    const health = await flociReq('GET', '/_floci/health');
    if (health.status !== 200) {
      throw new Error(`floci-gcp is not healthy at ${FLOCI_ENDPOINT}: HTTP ${health.status}`);
    }

    clients = createGcpClients({
      ...process.env,
      GOOGLE_CLOUD_PROJECT: PROJECT_ID,
      GCP_LOCATION: LOCATION,
      FLOCI_ENDPOINT,
      GCS_VOUCHER_BUCKET: voucherBucket,
      PUBSUB_BOOKING_TOPIC: topicName,
      PUBSUB_FULFILLMENT_SUB: subName,
      KMS_KEY_RING: kmsKeyRing,
      KMS_PII_KEY: kmsPiiKey,
      KMS_SIGN_KEY: kmsSignKey,
      CLOUD_TASKS_QUEUE: tasksQueue,
      SIGNER_SERVICE_ACCOUNT: signerSaEmail,
    });
  });

  afterAll(async () => {
    const cleanupTasks: Array<Promise<unknown>> = [];

    if (created.firestoreDoc) {
      cleanupTasks.push(
        clients.firestore
          .collection(firestoreCol)
          .doc(firestoreDocId)
          .delete()
          .catch(() => undefined),
      );
    }
    if (created.secret) {
      cleanupTasks.push(
        flociReq('DELETE', `/v1/projects/${PROJECT_ID}/secrets/${secretName}`).catch(
          () => undefined,
        ),
      );
    }
    if (created.sub) {
      cleanupTasks.push(
        flociReq('DELETE', `/v1/projects/${PROJECT_ID}/subscriptions/${subName}`).catch(
          () => undefined,
        ),
      );
    }
    if (created.topic) {
      cleanupTasks.push(
        flociReq('DELETE', `/v1/projects/${PROJECT_ID}/topics/${topicName}`).catch(
          () => undefined,
        ),
      );
    }
    if (created.queue) {
      cleanupTasks.push(
        flociReq(
          'DELETE',
          `/v2/projects/${PROJECT_ID}/locations/${LOCATION}/queues/${tasksQueue}`,
        ).catch(() => undefined),
      );
    }
    if (created.sa) {
      cleanupTasks.push(
        flociReq(
          'DELETE',
          `/v1/projects/${PROJECT_ID}/serviceAccounts/${encodeURIComponent(signerSaEmail)}`,
        ).catch(() => undefined),
      );
    }

    await Promise.all(cleanupTasks);

    if (created.object) {
      await flociReq(
        'DELETE',
        `/storage/v1/b/${voucherBucket}/o/${encodeURIComponent(uploadedObjectPath)}`,
      ).catch(() => undefined);
    }
    if (created.bucket) {
      await flociReq('DELETE', `/storage/v1/b/${voucherBucket}`).catch(() => undefined);
    }

    await clients.firestore.terminate().catch(() => undefined);
    await clients.pubsub.raw.close().catch(() => undefined);
  });

  it('reads Secret Manager secrets via SecretCacheClient and handles rotation on invalidate()', async () => {
    const createRes = await flociReq(
      'POST',
      `/v1/projects/${PROJECT_ID}/secrets?secretId=${secretName}`,
      { replication: { automatic: {} } },
    );
    expect(createRes.status).toBe(200);
    created.secret = true;

    const addV1 = await flociReq(
      'POST',
      `/v1/projects/${PROJECT_ID}/secrets/${secretName}:addVersion`,
      { payload: { data: Buffer.from('secret-v1', 'utf8').toString('base64') } },
    );
    expect(addV1.status).toBe(200);

    // Succeeds even though floci-gcp 0.16.0 omits payload.dataCrc32c
    expect(await clients.secrets.getSecret(secretName)).toBe('secret-v1');

    const addV2 = await flociReq(
      'POST',
      `/v1/projects/${PROJECT_ID}/secrets/${secretName}:addVersion`,
      { payload: { data: Buffer.from('secret-v2', 'utf8').toString('base64') } },
    );
    expect(addV2.status).toBe(200);

    // Still cached before invalidation
    expect(await clients.secrets.getSecret(secretName)).toBe('secret-v1');

    clients.secrets.invalidate(secretName);
    expect(await clients.secrets.getSecret(secretName)).toBe('secret-v2');
  });

  it('performs Firestore write/read/delete round-trip over gRPC', async () => {
    const docRef = clients.firestore.collection(firestoreCol).doc(firestoreDocId);
    const payload = {
      bookingId: firestoreDocId,
      status: 'PENDING_PAYMENT',
      totalPriceVnd: 1_850_000,
      tags: ['hotel', 'combo'],
    };

    await docRef.set(payload);
    created.firestoreDoc = true;

    const snap = await docRef.get();
    expect(snap.exists).toBe(true);
    expect(snap.data()).toEqual(payload);

    await docRef.delete();
    created.firestoreDoc = false;

    const deletedSnap = await docRef.get();
    expect(deletedSnap.exists).toBe(false);
  });

  it('encrypts/decrypts PII and signs digests via Cloud KMS', async () => {
    const kr = await flociReq(
      'POST',
      `/v1/projects/${PROJECT_ID}/locations/${LOCATION}/keyRings?keyRingId=${kmsKeyRing}`,
      {},
    );
    expect(kr.status).toBe(200);

    const piiKey = await flociReq(
      'POST',
      `/v1/projects/${PROJECT_ID}/locations/${LOCATION}/keyRings/${kmsKeyRing}/cryptoKeys?cryptoKeyId=${kmsPiiKey}`,
      { purpose: 'ENCRYPT_DECRYPT' },
    );
    expect(piiKey.status).toBe(200);

    const signKey = await flociReq(
      'POST',
      `/v1/projects/${PROJECT_ID}/locations/${LOCATION}/keyRings/${kmsKeyRing}/cryptoKeys?cryptoKeyId=${kmsSignKey}`,
      {
        purpose: 'ASYMMETRIC_SIGN',
        versionTemplate: { algorithm: 'RSA_SIGN_PKCS1_2048_SHA256' },
      },
    );
    expect(signKey.status).toBe(200);

    const passport = `VN-PASSPORT-${suffix}`;
    const ciphertext = await clients.kms.encryptPii(passport);
    expect(ciphertext.length).toBeGreaterThan(0);
    expect(ciphertext).not.toBe(passport);

    const decrypted = await clients.kms.decryptPii(ciphertext);
    expect(decrypted).toBe(passport);

    const signature = await clients.kms.signDigest(`voucher-payload-${suffix}`);
    expect(signature.length).toBeGreaterThan(0);
    expect(Buffer.from(signature, 'base64').length).toBeGreaterThan(0);
  });

  it('uploads vouchers to GCS and generates IAM SignBlob V4 signed URLs', async () => {
    const bucketRes = await flociReq('POST', `/storage/v1/b?project=${PROJECT_ID}`, {
      name: voucherBucket,
      location: 'US',
    });
    expect(bucketRes.status).toBe(200);
    created.bucket = true;

    const saRes = await flociReq('POST', `/v1/projects/${PROJECT_ID}/serviceAccounts`, {
      accountId: signerSaId,
      serviceAccount: { displayName: 'OTA Integration Signer' },
    });
    expect(saRes.status).toBe(200);
    created.sa = true;

    const voucherText = `Traveloka OTA Voucher ${suffix}`;
    const gsUri = await clients.storage.uploadVoucher(
      uploadedObjectPath,
      voucherText,
      'text/plain',
    );
    created.object = true;
    expect(gsUri).toBe(`gs://${voucherBucket}/${uploadedObjectPath}`);

    const readRes = await fetch(
      `${FLOCI_ENDPOINT}/storage/v1/b/${voucherBucket}/o/${encodeURIComponent(uploadedObjectPath)}?alt=media`,
      { headers: { Authorization: 'Bearer floci' } },
    );
    expect(readRes.status).toBe(200);
    expect(await readRes.text()).toBe(voucherText);

    const signedUrl = await clients.storage.createSignedUrl(uploadedObjectPath, 300);
    const parsed = new URL(signedUrl);
    expect(parsed.origin).toBe(FLOCI_ENDPOINT);
    expect(parsed.pathname).toBe(`/${voucherBucket}/${uploadedObjectPath}`);
    expect(parsed.searchParams.get('X-Goog-Algorithm')).toBe('GOOG4-RSA-SHA256');
    expect(parsed.searchParams.get('X-Goog-Expires')).toBe('300');
    expect(parsed.searchParams.get('X-Goog-Credential')).toContain(signerSaEmail);
    expect(parsed.searchParams.get('X-Goog-Signature')).toMatch(/^[0-9a-f]+$/);

    const signedReadRes = await fetch(signedUrl);
    expect(signedReadRes.status).toBe(200);
    expect(await signedReadRes.text()).toBe(voucherText);
  });

  it('publishes and consumes/acks BookingEvent via Pub/Sub', async () => {
    const tRes = await flociReq('PUT', `/v1/projects/${PROJECT_ID}/topics/${topicName}`, {});
    expect(tRes.status).toBe(200);
    created.topic = true;

    const sRes = await flociReq(
      'PUT',
      `/v1/projects/${PROJECT_ID}/subscriptions/${subName}`,
      {
        topic: `projects/${PROJECT_ID}/topics/${topicName}`,
        ackDeadlineSeconds: 10,
      },
    );
    expect(sRes.status).toBe(200);
    created.sub = true;

    const event: BookingEvent = {
      eventId: `evt-${suffix}`,
      eventType: 'booking.confirmed',
      bookingId: `bk-${suffix}`,
      bookingType: 'combo',
      occurredAt: new Date().toISOString(),
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    };

    let receivedData: BookingEvent | undefined;
    let receivedAttrs: Record<string, string> | undefined;

    const receivedPromise = new Promise<void>((resolve) => {
      const subscription = clients.pubsub.subscribeBookingEvents(subName, async (msg) => {
        receivedData = JSON.parse(msg.data.toString('utf8')) as BookingEvent;
        receivedAttrs = msg.attributes;
        msg.ack();
        await subscription.close();
        resolve();
      });
    });

    const messageId = await clients.pubsub.publishBookingEvent(event);
    expect(messageId.length).toBeGreaterThan(0);

    await receivedPromise;
    expect(receivedData).toEqual(event);
    expect(receivedAttrs?.eventType).toBe('booking.confirmed');
    expect(receivedAttrs?.bookingId).toBe(event.bookingId);
    expect(receivedAttrs?.traceparent).toBe(event.traceparent);
  });

  it('enqueues booking expiry task via Cloud Tasks control-plane API', async () => {
    const qRes = await flociReq(
      'POST',
      `/v2/projects/${PROJECT_ID}/locations/${LOCATION}/queues`,
      { name: `projects/${PROJECT_ID}/locations/${LOCATION}/queues/${tasksQueue}` },
    );
    expect(qRes.status).toBe(200);
    created.queue = true;

    const result = await clients.tasks.enqueueBookingExpiry({
      bookingId: `bk-${suffix}`,
      targetUrl: 'http://booking-service:3002/internal/bookings/expire',
      delaySeconds: 120,
    });

    expect(result.taskName).toContain(
      `projects/${PROJECT_ID}/locations/${LOCATION}/queues/${tasksQueue}/tasks/`,
    );
  });

  it('writes booking audit entry to Cloud Logging', async () => {
    await clients.auditLog.writeBookingAudit({
      testId: suffix,
      event: 'voucher.issued',
      bookingId: `bk-${suffix}`,
    });

    const listRes = await flociReq('POST', '/v2/entries:list', {
      resourceNames: [`projects/${PROJECT_ID}`],
      filter: `logName="projects/${PROJECT_ID}/logs/ota-booking-audit"`,
    });
    expect(listRes.status).toBe(200);
    const entries = (listRes.json.entries as Array<{ jsonPayload?: { testId?: string } }>) ?? [];
    expect(entries.some((e) => e.jsonPayload?.testId === suffix)).toBe(true);
  });
});
