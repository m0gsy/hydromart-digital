import { DomainError, HTTP_STATUS } from '@hydromart/platform';
import { Inject, Injectable } from '@nestjs/common';

import { IdentityPort } from '../ports/identity.port';
import {
  NotificationPreferenceRecord,
  NotificationPreferenceRepository,
} from '../ports/notification.repository';
import { CUSTOMER_TOKENS } from '../tokens';

/**
 * Turning promotions on while the use of one's data is limited. The two cannot both be true, and the
 * account screen would go on saying "no promotions" while they arrived.
 */
export class PromotionsWhileRestrictedError extends DomainError {
  readonly code = 'PDP_PROMOTIONS_WHILE_RESTRICTED';
  readonly status = HTTP_STATUS.CONFLICT;
  constructor() {
    super('Pemakaian datamu sedang dibatasi, jadi promo tetap mati. Akhiri pembatasannya dulu di Data pribadi saya.');
  }
}

type PreferencePatch = Partial<
  Pick<NotificationPreferenceRecord, 'push' | 'email' | 'whatsapp' | 'categories' | 'locale'>
>;

/** Per-customer notification channel preferences. Defaults to all-on. */
@Injectable()
export class NotificationService {
  constructor(
    @Inject(CUSTOMER_TOKENS.NotificationPreferenceRepository)
    private readonly prefs: NotificationPreferenceRepository,
    @Inject(CUSTOMER_TOKENS.IdentityPort) private readonly identity: Pick<IdentityPort, 'restrictedAmong'>,
  ) {}

  async get(customerId: string): Promise<NotificationPreferenceRecord> {
    const existing = await this.prefs.findByCustomerId(customerId);
    return (
      existing ?? {
        customerId,
        push: true,
        email: true,
        whatsapp: true,
        categories: {},
        locale: 'id',
      }
    );
  }

  /**
   * The customer's own switches. F-019: promotions cannot come back on while they limit the use of their
   * data. Only that one change asks auth-service, so every other switch works when it does not answer.
   */
  async updateOwn(customerId: string, patch: PreferencePatch): Promise<NotificationPreferenceRecord> {
    if (
      patch.categories?.marketing === true &&
      (await this.get(customerId)).categories.marketing === false &&
      (await this.identity.restrictedAmong([customerId])).has(customerId)
    ) {
      throw new PromotionsWhileRestrictedError();
    }
    return this.update(customerId, patch);
  }

  async update(customerId: string, patch: PreferencePatch): Promise<NotificationPreferenceRecord> {
    const current = await this.get(customerId);
    return this.prefs.upsert({
      customerId,
      push: patch.push ?? current.push,
      email: patch.email ?? current.email,
      whatsapp: patch.whatsapp ?? current.whatsapp,
      // Category patch merges over the stored map so one toggle doesn't wipe the rest.
      categories: patch.categories
        ? { ...current.categories, ...patch.categories }
        : current.categories,
      locale: patch.locale ?? current.locale,
    });
  }
}
