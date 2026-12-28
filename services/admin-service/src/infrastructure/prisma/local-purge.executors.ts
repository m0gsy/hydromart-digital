import { Prisma } from '../../../prisma/generated/client';
import { PurgeExecutor } from '../../application/ports/purge-executor.port';
import { PrismaService } from './prisma.service';

/** What is left of a webhook's body once its window is over. Never sent: a replay is refused on it. */
export const PURGED_PAYLOAD = { purged: true } as const;

export function isPurgedPayload(payload: unknown): boolean {
  return (payload as { purged?: unknown } | null)?.purged === true;
}

/** What a closed complaint reads as once its window is over. */
export const EXPIRED_TEXT = '[dihapus setelah masa simpan]';

/**
 * F-018: the three datasets admin-service holds itself. Each keeps its ROW, because who exported what,
 * whether a partner was reached and how many complaints a depot had are the operating record; what goes is
 * the part that is about a person.
 */
export function localPurgeExecutors(prisma: PrismaService): PurgeExecutor[] {
  return [
    {
      dataset: 'export_files',
      mode: 'DELETE',
      // The name goes with the bytes: the screen offers a download for every row that has one.
      purge: async (cutoff) =>
        (
          await prisma.exportLog.updateMany({
            where: { createdAt: { lt: cutoff }, content: { not: null } },
            data: { content: null, fileName: null },
          })
        ).count,
    },
    {
      dataset: 'webhook_payloads',
      mode: 'DELETE',
      purge: async (cutoff) => {
        const old = { createdAt: { lt: cutoff } };
        const [, scrubbed] = await prisma.$transaction([
          // Still queued after the whole window means its endpoint has been off all along. Left PENDING, it
          // would go out as an empty event the day the endpoint is switched back on.
          prisma.webhookDelivery.updateMany({
            where: { ...old, status: 'PENDING' },
            data: { status: 'DEAD', lastError: 'Lewat masa simpan sebelum sempat terkirim' },
          }),
          prisma.webhookDelivery.updateMany({
            where: { ...old, NOT: { payload: { equals: PURGED_PAYLOAD } } },
            data: { payload: PURGED_PAYLOAD satisfies Prisma.InputJsonValue },
          }),
        ]);
        return scrubbed.count;
      },
    },
    {
      dataset: 'support_tickets',
      mode: 'DELETE',
      purge: async (cutoff) => {
        const due = await prisma.supportTicket.findMany({
          where: {
            status: 'RESOLVED',
            subject: { not: EXPIRED_TEXT },
            // Tickets closed before `resolvedAt` existed have none; their opening date is all there is.
            OR: [{ resolvedAt: { lt: cutoff } }, { resolvedAt: null, createdAt: { lt: cutoff } }],
          },
          select: { id: true },
        });
        if (due.length === 0) return 0;
        const ids = due.map((t) => t.id);
        await prisma.$transaction([
          // The same columns an erasure clears (SupportTicketPrismaRepository.erasePerson).
          prisma.supportTicket.updateMany({
            where: { id: { in: ids } },
            data: {
              customerRef: 'Pelanggan',
              customerPhone: '-',
              subject: EXPIRED_TEXT,
              orderRef: null,
              customerId: null,
            },
          }),
          // Staff replies too, unlike an erasure: two years on, "sudah kami telepon Bu Ani di Jl. Melati"
          // says as much about her as her own message did.
          prisma.ticketMessage.updateMany({
            where: { ticketId: { in: ids } },
            data: { body: EXPIRED_TEXT },
          }),
        ]);
        return ids.length;
      },
    },
  ];
}
