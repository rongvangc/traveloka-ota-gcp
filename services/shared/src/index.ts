import {
  getFlociAuthToken,
  resolveGcpConfig,
  type GcpConfig,
} from './gcp/config';
import { createFirestoreClient, Firestore } from './gcp/firestore';
import { createKmsClient, type KmsClient } from './gcp/kms';
import { createAuditLogClient, type AuditLogClient } from './gcp/logging';
import {
  createPubSubClient,
  type PubSubClient,
  type PubSubReceivedMessage,
} from './gcp/pubsub';
import {
  createSecretCacheClient,
  createSecretManagerProvider,
  SecretCacheClient,
  type SecretCacheOptions,
  type SecretProvider,
} from './gcp/secrets';
import { createStorageClient, type StorageClient } from './gcp/storage';
import {
  createTasksClient,
  type EnqueueBookingExpiryParams,
  type TasksClient,
} from './gcp/tasks';

export interface GcpClients {
  config: GcpConfig;
  secrets: SecretCacheClient;
  firestore: Firestore;
  kms: KmsClient;
  storage: StorageClient;
  pubsub: PubSubClient;
  tasks: TasksClient;
  auditLog: AuditLogClient;
}

export function createGcpClients(
  env: Record<string, string | undefined> = process.env,
): GcpClients {
  const config = resolveGcpConfig(env);
  const authToken = getFlociAuthToken(env);

  return {
    config,
    secrets: createSecretCacheClient(config, authToken),
    firestore: createFirestoreClient(config),
    kms: createKmsClient(config, authToken),
    storage: createStorageClient(config, authToken),
    pubsub: createPubSubClient(config),
    tasks: createTasksClient(config, authToken),
    auditLog: createAuditLogClient(config, authToken),
  };
}

export {
  Firestore,
  SecretCacheClient,
  createSecretCacheClient,
  createSecretManagerProvider,
  resolveGcpConfig,
  createFirestoreClient,
  createKmsClient,
  createStorageClient,
  createPubSubClient,
  createTasksClient,
  createAuditLogClient,
  type GcpConfig,
  type SecretCacheOptions,
  type SecretProvider,
  type KmsClient,
  type StorageClient,
  type PubSubClient,
  type PubSubReceivedMessage,
  type TasksClient,
  type EnqueueBookingExpiryParams,
  type AuditLogClient,
};

export * from './types';
export * from './telemetry';
export * from './server';
