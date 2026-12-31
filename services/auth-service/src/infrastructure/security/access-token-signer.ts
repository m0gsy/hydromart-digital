import { createPublicKey } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import {
  EXTERNAL_TOKEN_ALGORITHM,
  TOKEN_ALGORITHM,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  keyThumbprint,
  userTokenKeys,
} from '@hydromart/platform';

import {
  AccessTokenClaims,
  AccessTokenSignerPort,
  SignedAccessToken,
} from '../../application/ports/access-token-signer.port';
import { AuthConfigService } from '../../config/auth-config.service';
import { parseSigningKey } from '../../config/external-access';

/**
 * Signs JWT access tokens with this service's own key (F-033), which no other service holds.
 * Without one, as on a developer machine, with the shared access secret.
 */
@Injectable()
export class AccessTokenSigner implements AccessTokenSignerPort {
  private readonly signWith: JwtSignOptions;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: AuthConfigService,
  ) {
    const signingKey = config.accessTokenSigningKey;
    if (!signingKey) {
      // Services that hold a public key refuse everything else, so this would refuse every sign-in.
      if (config.accessTokenPublicKeys) {
        throw new Error('ACCESS_TOKEN_PUBLIC_KEYS is set without ACCESS_TOKEN_SIGNING_KEY');
      }
      this.signWith = { secret: config.tokenPolicy.accessSecret, algorithm: TOKEN_ALGORITHM };
      return;
    }
    const privateKey = parseSigningKey(signingKey);
    const keyid = keyThumbprint(createPublicKey(privateKey));
    // Signing with a key the services cannot check would refuse every sign-in, everywhere. Not
    // starting is the milder failure: the deploy's health check puts the previous version back.
    if (!userTokenKeys(config.accessTokenPublicKeys).has(keyid)) {
      throw new Error('ACCESS_TOKEN_SIGNING_KEY does not belong to any key in ACCESS_TOKEN_PUBLIC_KEYS');
    }
    this.signWith = { privateKey, keyid, algorithm: EXTERNAL_TOKEN_ALGORITHM };
  }

  async sign(claims: AccessTokenClaims): Promise<SignedAccessToken> {
    const { accessTtlSeconds } = this.config.tokenPolicy;
    const token = await this.jwt.signAsync(claims, {
      ...this.signWith,
      expiresIn: accessTtlSeconds,
      // AUTH-5: say who minted it, what it is for, and how it is signed — and pin the
      // algorithm so a token cannot tell the verifier how to check it.
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
    });
    return { token, expiresIn: accessTtlSeconds };
  }
}
