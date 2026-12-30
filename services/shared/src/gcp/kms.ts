import { createHash } from 'node:crypto';
import { flociFetchJson, type GcpConfig } from './config';

export interface KmsClient {
  encryptPii(plaintext: string): Promise<string>;
  decryptPii(ciphertextBase64: string): Promise<string>;
  signDigest(data: string | Buffer): Promise<string>;
}

interface EncryptResponse {
  ciphertext?: string;
}

interface DecryptResponse {
  plaintext?: string;
}

interface AsymmetricSignResponse {
  signature?: string;
}

/**
 * Cloud KMS REST client targeting floci-gcp 0.16.0 (encrypt, decrypt, asymmetricSign
 * verified live natively via REST in docs/floci-compatibility.md).
 */
export function createKmsClient(config: GcpConfig, authToken: string): KmsClient {
  const keyRingBase = `${config.flociEndpoint}/v1/projects/${encodeURIComponent(config.projectId)}/locations/${encodeURIComponent(config.location)}/keyRings/${encodeURIComponent(config.kmsKeyRing)}`;
  const piiKeyBase = `${keyRingBase}/cryptoKeys/${encodeURIComponent(config.kmsPiiKey)}`;
  const signKeyVersionBase = `${keyRingBase}/cryptoKeys/${encodeURIComponent(config.kmsSignKey)}/cryptoKeyVersions/1`;

  return {
    async encryptPii(plaintext: string): Promise<string> {
      const plaintextB64 = Buffer.from(plaintext, 'utf8').toString('base64');
      const resp = await flociFetchJson<EncryptResponse>(
        `${piiKeyBase}:encrypt`,
        authToken,
        {
          method: 'POST',
          body: { plaintext: plaintextB64 },
        },
      );
      if (typeof resp.ciphertext !== 'string' || resp.ciphertext.length === 0) {
        throw new Error('KMS encrypt response missing ciphertext');
      }
      return resp.ciphertext;
    },

    async decryptPii(ciphertextBase64: string): Promise<string> {
      const resp = await flociFetchJson<DecryptResponse>(
        `${piiKeyBase}:decrypt`,
        authToken,
        {
          method: 'POST',
          body: { ciphertext: ciphertextBase64 },
        },
      );
      if (typeof resp.plaintext !== 'string') {
        throw new Error('KMS decrypt response missing plaintext');
      }
      return Buffer.from(resp.plaintext, 'base64').toString('utf8');
    },

    async signDigest(data: string | Buffer): Promise<string> {
      const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
      const sha256B64 = createHash('sha256').update(payload).digest('base64');
      const resp = await flociFetchJson<AsymmetricSignResponse>(
        `${signKeyVersionBase}:asymmetricSign`,
        authToken,
        {
          method: 'POST',
          body: { digest: { sha256: sha256B64 } },
        },
      );
      if (typeof resp.signature !== 'string' || resp.signature.length === 0) {
        throw new Error('KMS asymmetricSign response missing signature');
      }
      return resp.signature;
    },
  };
}
