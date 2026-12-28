import { Injectable, Logger } from '@nestjs/common';

import { CrmConfigService } from '../../config/crm-config.service';
import { GoogleApi } from './google-api';

/** The staff app. The customer app never asks. */
const PACKAGE_NAME = 'id.hydromart.ops';
const SCOPE = 'https://www.googleapis.com/auth/playintegrity';

/** The app asks right before it sends, so an older token was kept for the occasion. */
const MAX_AGE_MS = 10 * 60_000;

/** Best first. Google names every level the phone meets, and the strongest says the most. */
const DEVICE_LEVELS = ['MEETS_STRONG_INTEGRITY', 'MEETS_DEVICE_INTEGRITY', 'MEETS_BASIC_INTEGRITY'];

/** https://developer.android.com/google/play/integrity/verdicts. Every field can be missing. */
interface TokenPayload {
  requestDetails?: { requestPackageName?: string; requestHash?: string; timestampMillis?: string };
  appIntegrity?: { appRecognitionVerdict?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

/**
 * F-005: ask Google what phone and what app a punch or a handover came from.
 *
 * Here and not in hr-service or delivery-service because this service already holds the Google account,
 * and one more copy of that key is one more place to lose it.
 */
@Injectable()
export class PlayIntegrity {
  private readonly logger = new Logger(PlayIntegrity.name);
  private readonly google: GoogleApi | null;

  constructor(config: CrmConfigService) {
    const { clientEmail, privateKey } = config.fcm;
    this.google = clientEmail && privateKey ? new GoogleApi({ clientEmail, privateKey }, SCOPE) : null;
  }

  /**
   * One line for the record: the phone's level, and beside it anything Google holds against the app.
   * NOT_VERIFIED when Google could not be asked, which says nothing about the phone.
   */
  async verdict(token: string, requestHash: string): Promise<string> {
    const payload = await this.decode(token);
    if (!payload) return 'NOT_VERIFIED';
    const { requestDetails, appIntegrity, deviceIntegrity } = payload;
    // A good token taken from another phone, or from another punch.
    if (
      requestDetails?.requestPackageName !== PACKAGE_NAME ||
      requestDetails.requestHash !== requestHash
    ) {
      return 'WRONG_TOKEN';
    }
    if (!(Date.now() - Number(requestDetails.timestampMillis) < MAX_AGE_MS)) return 'STALE_TOKEN';
    const met = deviceIntegrity?.deviceRecognitionVerdict ?? [];
    const device = DEVICE_LEVELS.find((level) => met.includes(level)) ?? 'NO_INTEGRITY';
    const app = appIntegrity?.appRecognitionVerdict ?? 'UNEVALUATED';
    return app === 'PLAY_RECOGNIZED' ? device : `${device}, ${app}`;
  }

  private async decode(token: string): Promise<TokenPayload | null> {
    const accessToken = await this.google?.accessToken();
    if (!this.google || !accessToken) return null;
    try {
      const res = await this.google.post(
        `https://playintegrity.googleapis.com/v1/${PACKAGE_NAME}:decodeIntegrityToken`,
        { Authorization: `Bearer ${accessToken}` },
        { integrity_token: token },
      );
      const payload = (res.body as { tokenPayloadExternal?: TokenPayload } | undefined)
        ?.tokenPayloadExternal;
      if (res.status === 200 && payload) return payload;
      if (res.status === 401) this.google.forgetToken();
      // 403 until the Play Integrity API is on and the project is linked in Play Console.
      this.logger.warn(`Play Integrity did not decode the token (${res.status}).`);
    } catch (e) {
      this.logger.warn(`Play Integrity did not answer: ${(e as Error).message}`);
    }
    return null;
  }
}
