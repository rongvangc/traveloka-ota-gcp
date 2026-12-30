import { PubSub, type Message } from '@google-cloud/pubsub';
import type { BookingEvent } from '../types';
import type { GcpConfig } from './config';

export interface PubSubReceivedMessage {
  data: Buffer;
  attributes: Record<string, string>;
  ack: () => void;
  nack: () => void;
}

export interface PubSubClient {
  publishBookingEvent(event: BookingEvent): Promise<string>;
  subscribeBookingEvents(
    subscriptionName: string,
    handler: (msg: PubSubReceivedMessage) => Promise<void>,
    onError?: (err: Error) => void,
  ): { close: () => Promise<void> };
  /** Raw @google-cloud/pubsub instance for advanced/admin operations. */
  raw: PubSub;
}

/**
 * Creates a @google-cloud/pubsub wrapper targeting floci-gcp via PUBSUB_EMULATOR_HOST.
 */
export function createPubSubClient(config: GcpConfig): PubSubClient {
  if (!process.env.PUBSUB_EMULATOR_HOST) {
    process.env.PUBSUB_EMULATOR_HOST = config.flociHostPort;
  }

  const pubsub = new PubSub({
    projectId: config.projectId,
    apiEndpoint: config.flociHostPort,
  });

  return {
    raw: pubsub,

    async publishBookingEvent(event: BookingEvent): Promise<string> {
      const topic = pubsub.topic(config.bookingTopic);
      const attributes: Record<string, string> = {
        eventId: event.eventId,
        eventType: event.eventType,
        bookingId: event.bookingId,
        bookingType: event.bookingType,
      };
      if (event.traceparent) {
        attributes.traceparent = event.traceparent;
      }

      const data = Buffer.from(JSON.stringify(event), 'utf8');
      return topic.publishMessage({ data, attributes });
    },

    subscribeBookingEvents(
      subscriptionName: string,
      handler: (msg: PubSubReceivedMessage) => Promise<void>,
      onError?: (err: Error) => void,
    ): { close: () => Promise<void> } {
      const subscription = pubsub.subscription(subscriptionName);

      const handleError = (err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        if (onError) {
          onError(error);
        } else {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'pubsub',
              subscription: subscriptionName,
              message: error.message,
            }),
          );
        }
      };

      const onMessage = (message: Message) => {
        void handler({
          data: message.data,
          attributes: message.attributes ?? {},
          ack: () => message.ack(),
          nack: () => message.nack(),
        }).catch((err: unknown) => {
          try {
            handleError(err);
          } finally {
            message.nack();
          }
        });
      };

      subscription.on('message', onMessage);
      subscription.on('error', handleError);

      return {
        async close(): Promise<void> {
          subscription.removeListener('message', onMessage);
          subscription.removeListener('error', handleError);
          await subscription.close();
        },
      };
    },
  };
}
