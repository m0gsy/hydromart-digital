import { Injectable, Logger } from '@nestjs/common';

import { PushPayload, PushSenderPort } from '../../application/ports/push-sender.port';
import { WebPushSubscriptionRecord } from '../../application/ports/push.repository';
import { CrmConfigService } from '../../config/crm-config.service';
import { GoogleApi } from '../google/google-api';

/**
 * Firebase Cloud Messaging HTTP v1, written by hand against `node:crypto`.
 *
 * Not `firebase-admin`: that package is ~50 MB of transitive dependencies and a
 * Google-Cloud-wide surface, for one POST and one OAuth exchange. The repo already
 * hand-rolls its VAPID keygen and its web-push signing for the same reason, and the
 * whole of it fits below.
 *
 * An Android device registers as `fcm:<token>` in the same `endpoint` column a browser
 * subscription uses. That prefix is not laziness about the schema — `pending_migrations()`
 * in `deploy-common.sh` enforces the convention that a column ships one release BEFORE
 * the code reading it, so a new model would be two releases where a prefix is one. The
 * same trick is already in use for water-meter units. The cost is a table whose name is
 * now only half true, paid for with a comment in the schema.
 */
export const FCM_PREFIX = 'fcm:';

const ANDROID_CHANNEL_ID = 'hydromart_orders';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

@Injectable()
export class FcmSenderAdapter implements PushSenderPort {
  private readonly logger = new Logger(FcmSenderAdapter.name);
  private readonly enabled: boolean;
  private readonly projectId: string;
  private readonly google: GoogleApi;

  constructor(config: CrmConfigService) {
    const { projectId, clientEmail, privateKey } = config.fcm;
    this.projectId = projectId;
    this.google = new GoogleApi({ clientEmail, privateKey }, FCM_SCOPE);
    // Same fail-open shape as VAPID: unset credentials disable the transport rather than
    // stopping the service from booting. Without this, CI (which has no Firebase project)
    // could not start crm-service at all.
    this.enabled = Boolean(projectId && clientEmail && privateKey);
    if (!this.enabled) {
      this.logger.warn(
        'FCM credentials not set; Android push disabled (notifications still stored).',
      );
    }
  }

  /** Whether this adapter owns the endpoint — the composite sender's routing question. */
  static owns(endpoint: string): boolean {
    return endpoint.startsWith(FCM_PREFIX);
  }

  async send(
    sub: WebPushSubscriptionRecord,
    payload: PushPayload,
  ): Promise<{ ok: boolean; gone?: boolean }> {
    if (!this.enabled) return { ok: false };
    const deviceToken = sub.endpoint.slice(FCM_PREFIX.length);
    if (!deviceToken) return { ok: false, gone: true };

    const accessToken = await this.google.accessToken();
    if (!accessToken) return { ok: false };

    try {
      const res = await this.google.post(
        `https://fcm.googleapis.com/v1/projects/${this.projectId}/messages:send`,
        { Authorization: `Bearer ${accessToken}` },
        {
          message: {
            token: deviceToken,
            notification: { title: payload.title, body: payload.body },
            // Data values must be strings — FCM rejects the whole message otherwise, and
            // the click handler reads `url` from here.
            data: { ...(payload.url ? { url: payload.url } : {}), ...(payload.n ? { n: payload.n } : {}) },
            // HIGH wakes a phone in Doze or with the app killed; the default priority can
            // sit until the next maintenance window, which is a new order arriving late.
            // The channel id must equal the one the app creates (`ensureChannel` in
            // apps/web/src/lib/push.ts) and the manifest default.
            android: { priority: 'HIGH', notification: { channel_id: ANDROID_CHANNEL_ID } },
          },
        },
      );

      if (res.status === 200) return { ok: true };
      if (this.isUnregistered(res)) return { ok: false, gone: true };
      // A 401 means the cached token was rejected; drop it so the next send re-mints.
      if (res.status === 401) this.google.forgetToken();
      this.logger.warn(`FCM send failed (${res.status}) for ${sub.endpoint.slice(0, 24)}…`);
      return { ok: false };
    } catch (e) {
      this.logger.warn(`FCM send failed: ${(e as Error).message}`);
      return { ok: false };
    }
  }

  /**
   * A device that uninstalled the app or whose token rotated. FCM says so two ways and
   * both have to be read, because only one of them prunes the row: a 404 with
   * `UNREGISTERED`, or a 400 `INVALID_ARGUMENT` on a token that is no longer a token.
   * Treating every 4xx as "gone" would delete good subscriptions on a bad payload.
   */
  private isUnregistered(res: { status: number; body: unknown }): boolean {
    if (res.status !== 404 && res.status !== 400) return false;
    const error = (res.body as { error?: { status?: string; details?: { errorCode?: string }[] } })
      ?.error;
    if (error?.status === 'NOT_FOUND') return true;
    return (error?.details ?? []).some((d) => d?.errorCode === 'UNREGISTERED');
  }
}
