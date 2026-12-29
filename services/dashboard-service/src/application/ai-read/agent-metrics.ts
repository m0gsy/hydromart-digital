import { ForbiddenException } from '@nestjs/common';

import { AuthenticatedUser } from '@hydromart/platform';

/**
 * The only metrics a machine account holding aiReadAgent may read (AI-31; widened by the owner on 29 Dec 2026), on the
 * four routes that let it in: what the AI web's scheduled agents check, over the whole network. Keuangan: P-01, U-02,
 * U-04, U-05. Stok Depot: S-01. Kepatuhan: Q-01, Q-02, Q-03. SDM dan Operasional: V-02, V-03 and H-02 (attendance of a
 * closed month or year: counts and a rate, groups under 3 held back as for everyone). No other people metric, no pay,
 * and no text a person typed (a lab name, a hold note, a kind of permit): it is null for a machine (stock-metrics.ts).
 */
export const AI_AGENT_METRICS: ReadonlySet<string> = new Set(['P-01', 'U-02', 'U-04', 'U-05', 'S-01', 'Q-01', 'Q-02', 'Q-03', 'V-02', 'V-03', 'H-02']);

/** 403 when a machine account asks for any other metric; a person is not touched. */
export function assertAgentMetric(user: AuthenticatedUser, metric: string): void {
  if (user.via === 'machine' && !AI_AGENT_METRICS.has(metric)) {
    throw new ForbiddenException('Akun mesin ini hanya boleh membaca metrik yang disediakan untuk agen AI.');
  }
}
