import { createHash } from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import { flociFetchJson, type GcpConfig } from './config';

export interface StorageClient {
  uploadVoucher(
    objectPath: string,
    content: string | Buffer,
    contentType: string,
  ): Promise<string>;
  createSignedUrl(objectPath: string, expiresInSeconds?: number): Promise<string>;
}

interface SignBlobResponse {
  signedBlob?: string;
  keyId?: string;
}

function encodeObjectPath(objectPath: string): string {
  return objectPath
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function formatGoogDate(date: Date): { requestTimestamp: string; datestamp: string } {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return {
    requestTimestamp: iso,
    datestamp: iso.slice(0, 8),
  };
}

/**
 * GCS client using @google-cloud/storage for uploads against STORAGE_EMULATOR_HOST /
 * flociEndpoint, and IAM Credentials signBlob to generate GCS V4-format signed URLs
 * without requiring local service-account private keys.
 */
export function createStorageClient(config: GcpConfig, authToken: string): StorageClient {
  if (!process.env.STORAGE_EMULATOR_HOST) {
    process.env.STORAGE_EMULATOR_HOST = config.flociEndpoint;
  }

  const storage = new Storage({
    projectId: config.projectId,
    apiEndpoint: config.flociEndpoint,
  });

  const host = new URL(config.flociEndpoint).host;

  return {
    async uploadVoucher(
      objectPath: string,
      content: string | Buffer,
      contentType: string,
    ): Promise<string> {
      const normalizedPath = objectPath.replace(/^\/+/, '');
      const bucket = storage.bucket(config.voucherBucket);
      const file = bucket.file(normalizedPath);
      const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;

      await file.save(buffer, {
        contentType,
        resumable: false,
      });

      return `gs://${config.voucherBucket}/${normalizedPath}`;
    },

    async createSignedUrl(
      objectPath: string,
      expiresInSeconds = 3600,
    ): Promise<string> {
      const normalizedPath = objectPath.replace(/^\/+/, '');
      const encodedPath = encodeObjectPath(normalizedPath);
      const canonicalUri = `/${config.voucherBucket}/${encodedPath}`;
      const { requestTimestamp, datestamp } = formatGoogDate(new Date());
      const credentialScope = `${datestamp}/auto/storage/goog4_request`;
      const credential = `${config.signerServiceAccount}/${credentialScope}`;

      const queryParams: Array<[string, string]> = [
        ['X-Goog-Algorithm', 'GOOG4-RSA-SHA256'],
        ['X-Goog-Credential', credential],
        ['X-Goog-Date', requestTimestamp],
        ['X-Goog-Expires', String(expiresInSeconds)],
        ['X-Goog-SignedHeaders', 'host'],
      ];
      const canonicalQuery = queryParams
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');

      const canonicalRequest = [
        'GET',
        canonicalUri,
        canonicalQuery,
        `host:${host}`,
        '',
        'host',
        'UNSIGNED-PAYLOAD',
      ].join('\n');

      const canonicalRequestHash = createHash('sha256')
        .update(canonicalRequest, 'utf8')
        .digest('hex');

      const stringToSign = [
        'GOOG4-RSA-SHA256',
        requestTimestamp,
        credentialScope,
        canonicalRequestHash,
      ].join('\n');

      const signUrl = `${config.flociEndpoint}/v1/projects/-/serviceAccounts/${encodeURIComponent(config.signerServiceAccount)}:signBlob`;
      const signResp = await flociFetchJson<SignBlobResponse>(signUrl, authToken, {
        method: 'POST',
        body: {
          payload: Buffer.from(stringToSign, 'utf8').toString('base64'),
        },
      });

      if (typeof signResp.signedBlob !== 'string' || signResp.signedBlob.length === 0) {
        throw new Error('IAM signBlob response missing signedBlob');
      }

      const signatureHex = Buffer.from(signResp.signedBlob, 'base64').toString('hex');
      return `${config.flociEndpoint}${canonicalUri}?${canonicalQuery}&X-Goog-Signature=${signatureHex}`;
    },
  };
}
