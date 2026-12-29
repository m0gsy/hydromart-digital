/**
 * `?depotId=` when there is one to send, and nothing at all when there is not. For a path written as one template, which
 * is the shape the contract checks in `scripts/` can read.
 */
export const depotQuery = (depotId?: string | null): string =>
  depotId ? `?depotId=${encodeURIComponent(depotId)}` : '';
