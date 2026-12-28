import { Injectable } from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';

import { CryptoPort } from '../../application/ports/crypto.port';
import { AuthConfigService } from '../../config/auth-config.service';

/** Marks a hash made with OTP_PEPPER, so the check knows which way it was made. */
const PEPPERED = 'p1$';

/**
 * Cryptographic primitives for the auth-service.
 *
 * - Low-entropy secrets (OTP codes) are keyed with OTP_PEPPER and then use bcrypt (slow, salted).
 *   bcrypt alone does not save six digits from a leaked table: a million guesses is an hour's work.
 *   The pepper is not in the database, so the leak alone gives nothing to guess against.
 * - High-entropy opaque tokens (refresh tokens) use a keyed HMAC-SHA256 so they can
 *   be looked up by hash while remaining useless without the server secret.
 */
@Injectable()
export class CryptoService implements CryptoPort {
  private static readonly BCRYPT_ROUNDS = 10;

  constructor(private readonly config: AuthConfigService) {}

  generateNumericCode(length: number): string {
    let code = '';
    for (let i = 0; i < length; i += 1) {
      code += randomInt(0, 10).toString();
    }
    return code;
  }

  generateOpaqueToken(): string {
    return randomBytes(48).toString('base64url');
  }

  async hashSecret(value: string): Promise<string> {
    return PEPPERED + (await hash(this.pepper(value), CryptoService.BCRYPT_ROUNDS));
  }

  /** A hash without the marker is a code issued by the release before this one; it lives minutes. */
  verifySecret(value: string, hashed: string): Promise<boolean> {
    return hashed.startsWith(PEPPERED)
      ? compare(this.pepper(value), hashed.slice(PEPPERED.length))
      : compare(value, hashed);
  }

  private pepper(value: string): string {
    return createHmac('sha256', this.config.otpPepper).update(value).digest('hex');
  }

  hashToken(value: string): string {
    return createHmac('sha256', this.config.tokenPolicy.refreshSecret).update(value).digest('hex');
  }

  uuid(): string {
    return randomUUID();
  }
}
