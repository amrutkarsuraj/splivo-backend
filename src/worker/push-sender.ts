import { Logger } from '@nestjs/common';
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';

export interface PushMessage {
  token: string;
  title: string;
  body: string;
  /** Opaque routing data only: never amounts, UPI IDs or receipt links (TDD §8). */
  data: Record<string, string>;
}

export type PushResult = { ok: true } | { ok: false; permanent: boolean; error: string };

export interface PushSender {
  send(msg: PushMessage): Promise<PushResult>;
}

export const PUSH_SENDER = Symbol('PUSH_SENDER');

const PERMANENT = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
  'messaging/mismatched-credential',
]);

/** FCM; Apple devices go through FCM's APNs bridge. */
export class FcmPushSender implements PushSender {
  private readonly messaging = getMessaging(
    getApps()[0] ?? initializeApp({ credential: applicationDefault(), projectId: process.env.FIREBASE_PROJECT_ID }),
  );

  async send(msg: PushMessage): Promise<PushResult> {
    try {
      await this.messaging.send({
        token: msg.token,
        notification: { title: msg.title, body: msg.body },
        data: msg.data,
        android: { priority: 'high', notification: { channelId: 'splivo_activity', tag: msg.data.notificationId } },
        apns: { payload: { aps: { threadId: msg.data.scopeId ?? 'splivo' } } },
      });
      return { ok: true };
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'unknown';
      return { ok: false, permanent: PERMANENT.has(code), error: code };
    }
  }
}

/** Development: logs instead of sending (TDD §10 "mock push"). Never logs the token. */
export class LogPushSender implements PushSender {
  private readonly logger = new Logger('Push');

  async send(msg: PushMessage): Promise<PushResult> {
    this.logger.log(`push → ${msg.title}: ${msg.body} ${JSON.stringify(msg.data)}`);
    return { ok: true };
  }
}
