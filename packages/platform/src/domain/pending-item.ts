/**
 * HD-AK3a: one item waiting for a decision, as every holder of an approval queue answers it
 * when asked for `items=N`. Types only: the title is built by each holder from structured
 * fields, never from text a person typed (see contracts/ai-v1/approvals.openapi.json).
 */
export interface PendingItem {
  id: string;
  title: string;
  /** Integer rupiah when the item carries money; else null. */
  amountRp: number | null;
  /** Role key of whoever raised it, only when the item or the flow fixes it; else null. */
  requesterRole: string | null;
  /** UTC ISO time the item was raised (what `oldestAt` reads). */
  createdAt: string;
  depotId: string | null;
  /** The hydromart-digital web path that opens this item. */
  href: string;
}
