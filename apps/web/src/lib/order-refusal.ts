/**
 * The depot and the order service refuse a checkout with a sentence that names a product only by
 * its id:
 *
 *   Insufficient stock at the fulfilling depot: <uuid> (need 3, have 1), <uuid> (need 2, have 0).
 *   Product <uuid> is no longer available.
 *
 * A customer cannot read an id, but checkout holds the cart, so it can say which line it is. The
 * sentences are read defensively: one that does not match, or an id that is not in the cart,
 * leaves the generic wording the error code already has (`errors.byCode`).
 */
type Translate = (key: string, vars?: Record<string, string | number>) => string;

interface CartLineRef {
  productId: string;
  productName: string;
}

interface Refusal {
  code?: string;
  /** What `api.ts` made of the response: the wording for the code, else the server's sentence. */
  message: string;
  /** The server's own sentence, kept beside `message` for exactly this. */
  serverMessage?: string;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function lineFor(lines: readonly CartLineRef[], productId: string): CartLineRef | undefined {
  const wanted = productId.toLowerCase();
  return lines.find((l) => l.productId.toLowerCase() === wanted);
}

/** The cart lines a stock refusal names, with what was asked for and what the depot has. */
export function stockShortfalls(
  sentence: string | undefined,
  lines: readonly CartLineRef[],
): { name: string; need: number; have: number }[] {
  if (!sentence) return [];
  const found: { name: string; need: number; have: number }[] = [];
  for (const m of sentence.matchAll(new RegExp(`(${UUID}) \\(need (\\d+), have (\\d+)\\)`, 'gi'))) {
    const line = lineFor(lines, m[1] ?? '');
    if (line) found.push({ name: line.productName, need: Number(m[2]), have: Number(m[3]) });
  }
  return found;
}

/** The cart line an "is no longer available" refusal names, or null when it is not one. */
export function unavailableProductName(
  sentence: string | undefined,
  lines: readonly CartLineRef[],
): string | null {
  const m = new RegExp(`Product (${UUID}) is no longer available`, 'i').exec(sentence ?? '');
  return (m && lineFor(lines, m[1] ?? '')?.productName) || null;
}

/** What checkout shows for a refused order: the product by name when it can, else the plain wording. */
export function checkoutRefusalText(
  refusal: Refusal,
  lines: readonly CartLineRef[],
  t: Translate,
): string {
  if (refusal.code === 'ORDER_INSUFFICIENT_STOCK') {
    const short = stockShortfalls(refusal.serverMessage, lines);
    if (short.length > 0) {
      const items = short.map((s) =>
        t('order.checkout.stockShortLine', { name: s.name, need: s.need, have: s.have }),
      );
      return t('order.checkout.stockShortNamed', { items: items.join(', ') });
    }
  }
  if (refusal.code === 'ORDER_PRODUCT_UNAVAILABLE') {
    const name = unavailableProductName(refusal.serverMessage, lines);
    if (name) return t('order.checkout.productGone', { name });
  }
  return refusal.message;
}
