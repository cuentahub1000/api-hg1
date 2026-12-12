/**
 * Publishing to the platform hooks topic: the same topic, envelope and
 * switches api-auth uses, so its subscribers read these messages unchanged.
 *
 *   SNS_HOOKS_TOPIC_ARN   the topic (platform `/<env>/SNSHooksTopicARN`)
 *   USE_SNS_EVENTS        `true` to publish; anything else is off
 *
 * The message is `{ event, payload }` as JSON, nothing else. `publish` never
 * throws and never logs the payload: it answers whether the message was
 * accepted, and the caller (`_domain/events.ts`) keeps what was not sent for
 * the next attempt.
 */

import { log } from './logger';

/** One attempt may not hold a response longer than this. */
const PUBLISH_TIMEOUT_MS = 3_000;

let client: import('@aws-sdk/client-sns').SNSClient | undefined;

function topicArn(): string {
  return (process.env.SNS_HOOKS_TOPIC_ARN ?? '').trim();
}

export function eventsEnabled(): boolean {
  return process.env.USE_SNS_EVENTS === 'true' && topicArn() !== '';
}

export type Publish = (event: string, payload: unknown) => Promise<boolean>;

export const publish: Publish = async (event, payload) => {
  if (!eventsEnabled()) return false;
  const arn = topicArn();
  try {
    const { SNSClient, PublishCommand } = await import('@aws-sdk/client-sns');
    // arn:aws:sns:<region>:<account>:<name> — the topic's own region, wherever this runs.
    if (!client) client = new SNSClient({ region: arn.split(':')[3] || process.env.AWS_REGION || 'us-east-1', maxAttempts: 2 });
    const res = await client.send(
      new PublishCommand({ TopicArn: arn, Message: JSON.stringify({ event, payload }) }),
      { abortSignal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS) },
    );
    log.debug('event published', { event, messageId: res.MessageId });
    return true;
  } catch (err) {
    log.error('event publish failed', { event, err: String(err) });
    return false;
  }
};
