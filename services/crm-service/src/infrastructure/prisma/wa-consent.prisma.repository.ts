import { Injectable } from '@nestjs/common';

import {
  WaConsentInput,
  WaConsentRecord,
  WaConsentRepository,
  WaOptInCodeRecord,
} from '../../application/ports/wa.repository';
import { PrismaService } from './prisma.service';

const CODE_FIELDS = {
  id: true,
  code: true,
  kind: true,
  customerId: true,
  depotId: true,
  createdBy: true,
  expiresAt: true,
  usedAt: true,
  usedPhone: true,
} as const;

/** HD-12/HD-13: the per-number consent ledger, the opt-in codes and the AI web peer stamp. */
@Injectable()
export class WaConsentPrismaRepository implements WaConsentRepository {
  constructor(private readonly prisma: PrismaService) {}

  async append(input: WaConsentInput): Promise<boolean> {
    // ON CONFLICT DO NOTHING on (source, sourceRef): a replayed webhook or AI web item is a no-op.
    const { count } = await this.prisma.waConsent.createMany({ data: [input], skipDuplicates: true });
    return count === 1;
  }

  // Each list reads the NEWEST rows (one WhatsApp order adds one), handed back oldest first as before:
  // an oldest-first cap would drop the newest choice, a STOP, once a phone passes it.
  async listForPhone(phone: string): Promise<WaConsentRecord[]> {
    return (await this.prisma.waConsent.findMany({ where: { phone }, orderBy: { seq: 'desc' }, take: 1000 })).reverse();
  }

  async listForPhones(phones: string[]): Promise<WaConsentRecord[]> {
    return (
      await this.prisma.waConsent.findMany({ where: { phone: { in: phones } }, orderBy: { seq: 'desc' }, take: 5000 })
    ).reverse();
  }

  async listUtilityForCustomer(customerId: string): Promise<WaConsentRecord[]> {
    return (
      await this.prisma.waConsent.findMany({
        where: { customerId, purpose: 'UTILITY', waNumber: '1' },
        orderBy: { seq: 'desc' },
        take: 1000,
      })
    ).reverse();
  }

  /** Not commit-ordered: see the contract on the port (callers re-read an overlap window and dedupe on id). */
  listAfter(afterSeq: bigint, limit: number): Promise<WaConsentRecord[]> {
    return this.prisma.waConsent.findMany({
      where: { seq: { gt: afterSeq }, purpose: 'MARKETING', NOT: { source: 'AIWEB' } },
      orderBy: { seq: 'asc' },
      take: limit,
    });
  }

  createCode(input: {
    code: string;
    kind: string;
    customerId: string | null;
    depotId: string | null;
    createdBy: string;
    expiresAt: Date;
  }): Promise<WaOptInCodeRecord> {
    return this.prisma.waOptInCode.create({ data: input, select: CODE_FIELDS });
  }

  findCode(code: string): Promise<WaOptInCodeRecord | null> {
    return this.prisma.waOptInCode.findUnique({ where: { code }, select: CODE_FIELDS });
  }

  findCodeById(id: string): Promise<WaOptInCodeRecord | null> {
    return this.prisma.waOptInCode.findUnique({ where: { id }, select: CODE_FIELDS });
  }

  async claimCode(code: string, phone: string, now: Date): Promise<WaOptInCodeRecord | null> {
    const { count } = await this.prisma.waOptInCode.updateMany({
      where: { code, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now, usedPhone: phone },
    });
    return count === 1 ? this.findCode(code) : null;
  }

  async peerLastOkAt(peer: string): Promise<Date | null> {
    const row = await this.prisma.waPeerState.findUnique({ where: { peer } });
    return row ? row.lastOkAt : null;
  }

  async purgeBefore(cutoff: Date): Promise<number> {
    // A phone goes only when its newest row is older than the cutoff AND no purpose of it ends in a STOP
    // (newest row per phone and purpose): a MARKETING stop from the AI web survives a newer UTILITY grant.
    const consents = await this.prisma.$executeRaw`DELETE FROM "wa_consents" WHERE "phone" IN (
      SELECT "phone" FROM "wa_consents" GROUP BY "phone" HAVING MAX("recordedAt") < ${cutoff})
      AND "phone" NOT IN (
      SELECT n."phone" FROM (SELECT DISTINCT ON ("phone", "purpose") "phone", "granted" FROM "wa_consents" ORDER BY "phone", "purpose", "seq" DESC) n
      WHERE n."granted" = false)`;
    // The DAFTAR code is part of that proof (it links a customer to the phone that used it), so it leaves with it: a code
    // older than the cutoff goes once no consent row of its phone is left (a STOP number keeps its rows, so its code too),
    // and one never used goes at the same age. Two statements, not a transaction: this repository also runs on a
    // transaction's client, and a code left by a failed second statement goes on the next daily run.
    const codes = await this.prisma.$executeRaw`DELETE FROM "wa_opt_in_codes" c WHERE c."createdAt" < ${cutoff}
      AND (c."usedPhone" IS NULL OR NOT EXISTS (SELECT 1 FROM "wa_consents" w WHERE w."phone" = c."usedPhone"))`;
    return consents + codes;
  }

  async stampPeer(peer: string, now: Date, lastSeq: bigint): Promise<void> {
    await this.prisma.waPeerState.upsert({
      where: { peer },
      create: { peer, lastOkAt: now, lastSeq },
      update: { lastOkAt: now, lastSeq },
    });
  }
}
