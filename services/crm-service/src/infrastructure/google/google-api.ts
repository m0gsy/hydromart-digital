import { createSign } from 'node:crypto';

import { Logger } from '@nestjs/common';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** Google issues one-hour tokens; re-mint a minute early so none is spent in flight. */
const TOKEN_SKEW_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 10_000;

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * One Google service account speaking to one Google API: the OAuth exchange and a POST, written by hand
 * against `node:crypto` for the reason given in `fcm.sender.adapter.ts`.
 */
export class GoogleApi {
  private readonly logger = new Logger(GoogleApi.name);

  /** Cached OAuth access token; `expiresAt` is epoch seconds. */
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly account: { clientEmail: string; privateKey: string },
    private readonly scope: string,
  ) {}

  /** The token was refused: the next call mints a new one. */
  forgetToken(): void {
    this.token = null;
  }

  /** Mint (or reuse) an OAuth access token from the service account's key. */
  async accessToken(): Promise<string | null> {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.expiresAt > now) return this.token.value;

    const claims = {
      iss: this.account.clientEmail,
      scope: this.scope,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    };
    const signingInput = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
      JSON.stringify(claims),
    )}`;

    let assertion: string;
    try {
      const signer = createSign('RSA-SHA256');
      signer.update(signingInput);
      assertion = `${signingInput}.${signer.sign(this.account.privateKey, 'base64url')}`;
    } catch (e) {
      // A malformed key is a configuration error, not a per-message failure — say so
      // once per send rather than letting it look like a network problem.
      this.logger.error(`Google private key is unusable: ${(e as Error).message}`);
      return null;
    }

    try {
      const res = await this.post(
        TOKEN_URL,
        { 'content-type': 'application/x-www-form-urlencoded' },
        new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
      );
      const body = res.body as { access_token?: string; expires_in?: number } | undefined;
      if (res.status !== 200 || !body?.access_token) {
        this.logger.warn(`Google token exchange failed (${res.status}).`);
        return null;
      }
      this.token = {
        value: body.access_token,
        expiresAt: now + (body.expires_in ?? 3600) - TOKEN_SKEW_SECONDS,
      };
      return this.token.value;
    } catch (e) {
      this.logger.warn(`Google token exchange failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** One POST with a deadline. `fetch` has none, and a hung Google is not a reason to hang. */
  async post(
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const form = body instanceof URLSearchParams;
      const res = await fetch(url, {
        method: 'POST',
        headers: form ? headers : { ...headers, 'content-type': 'application/json' },
        body: form ? body.toString() : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      return { status: res.status, body: parsed };
    } finally {
      clearTimeout(timer);
    }
  }
}
