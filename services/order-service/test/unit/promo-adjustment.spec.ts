import { CreateOrderItemData } from '../../src/application/ports/order.repository';
import { AutoApplyQuoteResult } from '../../src/application/ports/promo-auto-apply.port';
import { applyOnePromo, applyPromoQuote, stockLinesFor, summarizeAppliedPromos } from '../../src/domain/promo-adjustment';

const item = (overrides: Partial<CreateOrderItemData> = {}): CreateOrderItemData => ({
  productId: 'p1',
  productName: 'Galon 19L',
  sku: 'GAL-19',
  unit: 'galon',
  volumeMl: 19000,
  isGallon: true,
  unitPrice: 8000,
  quantity: 2,
  lineTotal: 16000,
  ...overrides,
});

const emptyQuote: AutoApplyQuoteResult = {
  lines: [],
  shippingAppliedRuleId: null,
  shippingFeeOverride: null,
};

describe('applyPromoQuote', () => {
  it('leaves items and subtotal unchanged when nothing matched', () => {
    const result = applyPromoQuote([item()], emptyQuote);
    expect(result.items).toEqual([item()]);
    expect(result.subtotal).toBe(16000);
  });

  it('builds appliedLines with a no-op entry when nothing matched', () => {
    const result = applyPromoQuote([item()], emptyQuote);
    expect(result.appliedLines).toEqual([
      { productId: 'p1', unitPrice: 8000, quantity: 2, appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0 },
    ]);
  });

  it('applies a SPECIAL_PRICE adjustment: same row, new unitPrice/lineTotal', () => {
    const quote: AutoApplyQuoteResult = {
      lines: [{ productId: 'p1', appliedRuleIds: ['r1'], unitPriceAfter: 7000, freeQty: 0, lineTotal: 14000 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    const result = applyPromoQuote([item()], quote);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ unitPrice: 7000, quantity: 2, lineTotal: 14000 });
    expect(result.subtotal).toBe(14000);
    // appliedLines carries the ORIGINAL unitPrice/quantity alongside the quote's result —
    // promo-service's apply() needs both to compute the audit discountValue itself.
    expect(result.appliedLines).toEqual([
      { productId: 'p1', unitPrice: 8000, quantity: 2, appliedRuleIds: ['r1'], unitPriceAfter: 7000, freeQty: 0 },
    ]);
  });

  it('adds a separate zero-price row for BUY_X_GET_Y free units', () => {
    const quote: AutoApplyQuoteResult = {
      lines: [{ productId: 'p1', appliedRuleIds: ['r1'], unitPriceAfter: 8000, freeQty: 2, lineTotal: 16000 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    const result = applyPromoQuote([item()], quote);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({ productId: 'p1', quantity: 2, unitPrice: 8000, lineTotal: 16000 });
    expect(result.items[1]).toMatchObject({ productId: 'p1', quantity: 2, unitPrice: 0, lineTotal: 0 });
    // Free row keeps the same catalog identity (name/sku/unit/volumeMl/isGallon) so stock,
    // galon counting and the receipt all still recognise what product it is.
    expect(result.items[1]).toMatchObject({
      productName: 'Galon 19L',
      sku: 'GAL-19',
      unit: 'galon',
      volumeMl: 19000,
      isGallon: true,
    });
    expect(result.subtotal).toBe(16000);
    // appliedLines stays ONE entry per original line (not split like `items` is) — the
    // free-row split is an order-presentation detail, not something promo-service's audit
    // needs duplicated.
    expect(result.appliedLines).toEqual([
      { productId: 'p1', unitPrice: 8000, quantity: 2, appliedRuleIds: ['r1'], unitPriceAfter: 8000, freeQty: 2 },
    ]);
  });

  it('leaves a line whose quote result matched no rule untouched', () => {
    // Fix 5: matched to `items` BY POSITION. promo-service always returns one LineResult
    // per request line (evaluateLine), so "nothing matched" is a neutral result at the SAME
    // index — never a missing or differently-productId'd entry, which could not happen from
    // a real quote() response and is no longer how this function decides a no-op.
    const quote: AutoApplyQuoteResult = {
      lines: [{ productId: 'p1', appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0, lineTotal: 16000 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    const result = applyPromoQuote([item()], quote);
    expect(result.items).toEqual([item()]);
    expect(result.subtotal).toBe(16000);
  });

  it('sums subtotal correctly across several lines, some adjusted some not', () => {
    const items = [item(), item({ productId: 'p2', unitPrice: 5000, quantity: 1, lineTotal: 5000 })];
    const quote: AutoApplyQuoteResult = {
      lines: [{ productId: 'p1', appliedRuleIds: ['r1'], unitPriceAfter: 6000, freeQty: 0, lineTotal: 12000 }],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    const result = applyPromoQuote(items, quote);
    expect(result.subtotal).toBe(17000); // 12000 (p1 after promo) + 5000 (p2 untouched)
  });
});

describe('applyPromoQuote skips wholesale-priced products', () => {
  it('leaves a skipped product at its band price, with no rule and no free row, while others still match', () => {
    const items = [item({ quantity: 4, lineTotal: 32000 }), item({ productId: 'p2', unitPrice: 5000, quantity: 2, lineTotal: 10000 })];
    const quote: AutoApplyQuoteResult = {
      lines: [
        { productId: 'p1', appliedRuleIds: ['bogo-1'], unitPriceAfter: 6000, freeQty: 1, lineTotal: 24000 },
        { productId: 'p2', appliedRuleIds: ['special-1'], unitPriceAfter: 4000, freeQty: 0, lineTotal: 8000 },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    const result = applyPromoQuote(items, quote, new Set(['p1']));

    expect(result.items).toHaveLength(2); // no free row for the wholesale line
    expect(result.items[0]).toMatchObject({ productId: 'p1', unitPrice: 8000, quantity: 4 });
    expect(result.items[1]).toMatchObject({ productId: 'p2', unitPrice: 4000 });
    expect(result.subtotal).toBe(32000 + 8000);
    expect(result.appliedLines[0]).toMatchObject({ appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0 });
  });
});

describe('stockLinesFor', () => {
  it('returns one line per distinct productId when there is no split', () => {
    expect(stockLinesFor([item()])).toEqual([{ productId: 'p1', quantity: 2 }]);
  });

  it('sums quantity across a paid row and a free row for the same product', () => {
    const items = [item({ quantity: 2 }), item({ unitPrice: 0, quantity: 2, lineTotal: 0 })];
    expect(stockLinesFor(items)).toEqual([{ productId: 'p1', quantity: 4 }]);
  });

  it('keeps separate products separate', () => {
    const items = [item(), item({ productId: 'p2', quantity: 1 })];
    expect(stockLinesFor(items)).toEqual(
      expect.arrayContaining([
        { productId: 'p1', quantity: 2 },
        { productId: 'p2', quantity: 1 },
      ]),
    );
  });
});

describe('applyPromoQuote matches quote.lines to items BY POSITION', () => {
  it('gives two separate lines for the same productId their OWN quote result, not a shared one', () => {
    // Same product, two separate cart lines — nothing stops this at the DTO level. The
    // first line qualifies for a minQty-gated BOGO (quantity 4), the second does not
    // (quantity 1). A productId-keyed Map would collapse both onto whichever quote entry
    // it saw last; matching by index must keep them apart.
    const items = [
      item({ quantity: 4, lineTotal: 32000 }),
      item({ quantity: 1, lineTotal: 8000 }),
    ];
    const quote: AutoApplyQuoteResult = {
      lines: [
        // index 0 (quantity 4): qualifies, 1 free unit granted
        { productId: 'p1', appliedRuleIds: ['bogo-1'], unitPriceAfter: 8000, freeQty: 1, lineTotal: 32000 },
        // index 1 (quantity 1): does not qualify, untouched
        { productId: 'p1', appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0, lineTotal: 8000 },
      ],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
    };
    const result = applyPromoQuote(items, quote);

    // Line 0: paid row unchanged + a separate free row for its own 1 free unit.
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toMatchObject({ quantity: 4, unitPrice: 8000, lineTotal: 32000 });
    expect(result.items[1]).toMatchObject({ quantity: 1, unitPrice: 0, lineTotal: 0 });
    // Line 1 (the non-qualifying one): untouched, no free row of its own.
    expect(result.items[2]).toMatchObject({ quantity: 1, unitPrice: 8000, lineTotal: 8000 });

    expect(result.appliedLines).toEqual([
      { productId: 'p1', unitPrice: 8000, quantity: 4, appliedRuleIds: ['bogo-1'], unitPriceAfter: 8000, freeQty: 1 },
      { productId: 'p1', unitPrice: 8000, quantity: 1, appliedRuleIds: [], unitPriceAfter: 8000, freeQty: 0 },
    ]);
  });
});

describe('summarizeAppliedPromos', () => {
  const line = (o: Partial<Parameters<typeof summarizeAppliedPromos>[0]['appliedLines'][number]> = {}) => ({
    productId: 'p1',
    unitPrice: 8000,
    quantity: 3,
    appliedRuleIds: [] as string[],
    unitPriceAfter: 8000,
    freeQty: 0,
    ...o,
  });
  const none = {
    orderDiscount: { ruleId: null, amount: 0 },
    shipping: { ruleId: null, saved: 0 },
    gifts: [],
  };

  it('values a price cut as the unit drop times the quantity', () => {
    const out = summarizeAppliedPromos({
      ...none,
      appliedLines: [line({ appliedRuleIds: ['r1'], unitPriceAfter: 6000 })],
      ruleNames: { r1: 'Jumat Berkah' },
    });
    expect(out).toEqual([{ ruleId: 'r1', name: 'Jumat Berkah', effect: 'PRICE', amountIdr: 6000 }]);
  });

  it('values free units at their post-discount price, the way apply() records them', () => {
    const out = summarizeAppliedPromos({
      ...none,
      appliedLines: [line({ appliedRuleIds: ['b1'], freeQty: 3, unitPriceAfter: 8000 })],
      ruleNames: { b1: 'Beli 1 Gratis 1' },
    });
    expect(out).toEqual([{ ruleId: 'b1', name: 'Beli 1 Gratis 1', effect: 'FREE', amountIdr: 24000 }]);
  });

  it('keeps a price rule and a free-unit rule on the same line apart', () => {
    const out = summarizeAppliedPromos({
      ...none,
      appliedLines: [line({ appliedRuleIds: ['p1', 'b1'], unitPriceAfter: 6000, freeQty: 1 })],
      ruleNames: { p1: 'Harga Khusus', b1: 'Beli 3 Gratis 1' },
    });
    expect(out).toEqual([
      { ruleId: 'p1', name: 'Harga Khusus', effect: 'PRICE', amountIdr: 6000 },
      { ruleId: 'b1', name: 'Beli 3 Gratis 1', effect: 'FREE', amountIdr: 6000 },
    ]);
  });

  it('adds one rule across several lines into a single entry, biggest first', () => {
    const out = summarizeAppliedPromos({
      ...none,
      appliedLines: [
        line({ productId: 'a', appliedRuleIds: ['r1'], unitPriceAfter: 7000, quantity: 1 }),
        line({ productId: 'b', appliedRuleIds: ['r1'], unitPriceAfter: 7000, quantity: 2 }),
        line({ productId: 'c', appliedRuleIds: ['r2'], unitPriceAfter: 7500, quantity: 1 }),
      ],
      ruleNames: { r1: 'A', r2: 'B' },
    });
    expect(out).toEqual([
      { ruleId: 'r1', name: 'A', effect: 'PRICE', amountIdr: 3000 },
      { ruleId: 'r2', name: 'B', effect: 'PRICE', amountIdr: 500 },
    ]);
  });

  it('lists the order discount, the shipping saving and the gift', () => {
    const out = summarizeAppliedPromos({
      appliedLines: [],
      orderDiscount: { ruleId: 'o1', amount: 5000 },
      shipping: { ruleId: 's1', saved: 1500 },
      gifts: [{ promoRuleId: 'g1', value: 3000 }],
      ruleNames: { o1: 'Belanja Hemat', s1: 'Ongkir Murah', g1: 'Bonus Tutup' },
    });
    expect(out).toEqual([
      { ruleId: 'o1', name: 'Belanja Hemat', effect: 'ORDER', amountIdr: 5000 },
      { ruleId: 'g1', name: 'Bonus Tutup', effect: 'GIFT', amountIdr: 3000 },
      { ruleId: 's1', name: 'Ongkir Murah', effect: 'SHIPPING', amountIdr: 1500 },
    ]);
  });

  it('skips a rule with nothing taken off, and a rule whose name was not sent', () => {
    const out = summarizeAppliedPromos({
      appliedLines: [line({ appliedRuleIds: ['unnamed'], unitPriceAfter: 6000 })],
      orderDiscount: { ruleId: 'o1', amount: 0 },
      shipping: { ruleId: 's1', saved: 0 },
      gifts: [],
      ruleNames: {},
    });
    expect(out).toEqual([]);
  });

  it('does not guess when a line claims more rules than it won', () => {
    // promo-service pushes exactly one id per win; a mismatch means the line is not what it
    // says, and a wrong name on the till is worse than none.
    const out = summarizeAppliedPromos({
      ...none,
      appliedLines: [line({ appliedRuleIds: ['r1', 'r2'], unitPriceAfter: 6000 })],
      ruleNames: { r1: 'A', r2: 'B' },
    });
    expect(out).toEqual([]);
  });
});

describe('applyPromoQuote clamp (cheapest wins)', () => {
  const quoteFor = (unitPriceAfter: number, appliedRuleIds: string[], freeQty = 0): AutoApplyQuoteResult => ({
    lines: [{ productId: 'p1', appliedRuleIds, unitPriceAfter, freeQty, lineTotal: unitPriceAfter * 2 }],
    shippingAppliedRuleId: null,
    shippingFeeOverride: null,
  });

  it('never bills above the dynamic price and drops the attribution (Galaxy: 7.000 vs promo 7.500)', () => {
    const r = applyPromoQuote([item({ unitPrice: 7000, lineTotal: 14000 })], quoteFor(7500, ['r1']));
    expect(r.items[0].unitPrice).toBe(7000);
    expect(r.items[0].lineTotal).toBe(14000);
    expect(r.subtotal).toBe(14000);
    expect(r.appliedLines[0]).toMatchObject({ unitPrice: 7000, unitPriceAfter: 7000, appliedRuleIds: [] });
  });

  it('keeps the attribution when the promo really is cheaper', () => {
    const r = applyPromoQuote([item({ unitPrice: 7000 })], quoteFor(6000, ['r1']));
    expect(r.items[0].unitPrice).toBe(6000);
    expect(r.appliedLines[0].appliedRuleIds).toEqual(['r1']);
  });

  it('keeps the BOGO attribution when free units exist even if the price is clamped', () => {
    const r = applyPromoQuote([item({ unitPrice: 7000 })], quoteFor(8000, ['bogo'], 1));
    expect(r.items.map((i) => [i.unitPrice, i.quantity])).toEqual([
      [7000, 2],
      [0, 1],
    ]);
    expect(r.appliedLines[0]).toMatchObject({ appliedRuleIds: ['bogo'], unitPriceAfter: 7000, freeQty: 1 });
  });
});

describe('applyOnePromo: one promo per order, every kind (owner decision 2026-12-30)', () => {
  // 5 galons at Rp8.000. Friday price Rp7.000 saves Rp5.000.
  const basket = (quantity = 5, unitPrice = 8000, normal = 8000) => ({
    items: [item({ unitPrice, quantity, lineTotal: unitPrice * quantity })],
    normalUnitPrices: [normal],
    tieredProductIds: new Set<string>(),
  });
  const line = (unitPriceAfter: number, freeQty = 0, rule = 'item') => ({
    productId: 'p1',
    appliedRuleIds: [rule],
    unitPriceAfter,
    freeQty,
    lineTotal: 0,
  });
  const gift = { promoRuleId: 'gift', productId: 'g1', quantity: 1, triggerProductId: 'p1' };
  const everything: AutoApplyQuoteResult = {
    lines: [line(7000)],
    shippingAppliedRuleId: 'ship',
    shippingFeeOverride: 1000,
    orderDiscountRuleId: 'order',
    orderDiscountAmount: 4000,
    gifts: [gift],
    ruleNames: { item: 'Jumat Berkah' },
  };
  const worth = { deliveryFee: 1500, giftValue: 3000 }; // ongkir promo: 5 x 500 = 2500

  /** The kinds that changed the bill. The rule under test: never more than one. */
  const won = (r: ReturnType<typeof applyOnePromo>): string[] => [
    ...(r.appliedLines.some((l) => l.appliedRuleIds.length > 0 || l.freeQty > 0) ? ['item'] : []),
    ...((r.quote.orderDiscountAmount ?? 0) > 0 ? ['order'] : []),
    ...((r.quote.gifts ?? []).length > 0 ? ['gift'] : []),
    ...(r.quote.shippingFeeOverride !== null ? ['shipping'] : []),
  ];

  it('gives the lower price alone when it saves the most', () => {
    const r = applyOnePromo(basket(), everything, worth);
    expect(won(r)).toEqual(['item']);
    expect(r.subtotal).toBe(35000);
    expect(r.quote).toMatchObject({
      orderDiscountRuleId: null,
      orderDiscountAmount: 0,
      gifts: [],
      shippingAppliedRuleId: null,
      shippingFeeOverride: null,
      ruleNames: { item: 'Jumat Berkah' },
    });
  });

  it('gives the order discount alone, on the normal price', () => {
    const r = applyOnePromo(basket(), { ...everything, orderDiscountAmount: 6000 }, worth);
    expect(won(r)).toEqual(['order']);
    expect(r.quote).toMatchObject({ orderDiscountRuleId: 'order', orderDiscountAmount: 6000 });
    expect(r.subtotal).toBe(40000);
    expect(r.base.subtotal).toBe(40000);
    expect(r.items).toHaveLength(1);
  });

  it('gives the gift alone, on the normal price', () => {
    const r = applyOnePromo(basket(), everything, { ...worth, giftValue: 5500 });
    expect(won(r)).toEqual(['gift']);
    expect(r.quote.gifts).toEqual([gift]);
    expect(r.subtotal).toBe(40000);
  });

  it('gives the cheaper ongkir alone, on the normal price', () => {
    const r = applyOnePromo(basket(), everything, { ...worth, deliveryFee: 3000 }); // 5 x 2000
    expect(won(r)).toEqual(['shipping']);
    expect(r.quote).toMatchObject({ shippingAppliedRuleId: 'ship', shippingFeeOverride: 1000 });
    expect(r.subtotal).toBe(40000);
  });

  it('gives the free units alone, and they win a tie', () => {
    const free = { ...everything, lines: [line(8000, 2, 'bogo')], orderDiscountAmount: 16000 };
    const tie = applyOnePromo(basket(), free, worth);
    expect(won(tie)).toEqual(['item']);
    expect(tie.items.map((i) => [i.quantity, i.unitPrice])).toEqual([[5, 8000], [2, 0]]);

    const beaten = applyOnePromo(basket(), { ...free, orderDiscountAmount: 16001 }, worth);
    expect(won(beaten)).toEqual(['order']);
    expect(beaten.items.map((i) => [i.quantity, i.unitPrice])).toEqual([[5, 8000]]);
  });

  it("counts the depot's own price cut of the day as the item promo", () => {
    const cut = basket(5, 7000, 8000); // no rule: saves Rp5.000 by itself
    const none = { ...everything, lines: [{ ...line(7000), appliedRuleIds: [] }] };
    const kept = applyOnePromo(cut, none, worth);
    expect(won(kept)).toEqual([]);
    expect(kept.subtotal).toBe(35000);

    const lost = applyOnePromo(cut, { ...none, orderDiscountAmount: 6000 }, worth);
    expect(won(lost)).toEqual(['order']);
    expect(lost.subtotal).toBe(40000);
    expect(lost.base.items[0].unitPrice).toBe(8000);
  });

  it('keeps a price the depot raised, whatever wins', () => {
    const raised = basket(5, 9000, 8000);
    const none = { ...everything, lines: [{ ...line(9000), appliedRuleIds: [] }] };
    expect(applyOnePromo(raised, none, worth).subtotal).toBe(45000);
  });

  it('leaves a wholesale line at its band price and never counts the band as a promo', () => {
    const tiered = { ...basket(20, 6000, 6000), tieredProductIds: new Set(['p1']) };
    const r = applyOnePromo(tiered, { ...everything, lines: [line(6000)] }, worth);
    expect(won(r)).toEqual(['shipping']); // 20 x 500 = 10.000 beats 4.000 and 3.000
    expect(r.subtotal).toBe(120000);
  });

  it('gives no ongkir promo on a pick-up, or one above the depot fee', () => {
    const onlyShipping = { ...emptyQuote, shippingAppliedRuleId: 'ship', shippingFeeOverride: 1000 };
    for (const deliveryFee of [0, 1000]) {
      const r = applyOnePromo(basket(), onlyShipping, { deliveryFee, giftValue: 0 });
      expect(won(r)).toEqual([]);
      expect(r.quote.shippingAppliedRuleId).toBeNull();
    }
  });

  it('never takes more than the goods are worth, and ignores a gift worth nothing', () => {
    const r = applyOnePromo(basket(1), { ...emptyQuote, orderDiscountRuleId: 'order', orderDiscountAmount: 90000, gifts: [gift] }, { deliveryFee: 0, giftValue: 0 });
    expect(won(r)).toEqual(['order']);
    expect(r.quote.orderDiscountAmount).toBe(8000);
    expect(won(applyOnePromo(basket(1), { ...emptyQuote, gifts: [gift] }, { deliveryFee: 0, giftValue: 0 }))).toEqual([]);
  });

  it('a voucher still replaces them all and lists the normal price', () => {
    const r = applyOnePromo(basket(5, 7000, 8000), emptyQuote, { deliveryFee: 3000, giftValue: 0 }, true);
    expect(won(r)).toEqual([]);
    expect(r.subtotal).toBe(40000);
  });

  it('never applies two kinds, and never less than the best one, over many baskets', () => {
    for (const qty of [1, 2, 3, 5, 10]) {
      for (const lines of [[], [line(7000)], [line(8000, 1)], [line(8000, qty)]]) {
        for (const amount of [0, 5000, 20000]) {
          for (const giftValue of [0, 6000, 30000]) {
            for (const deliveryFee of [0, 2000, 6000]) {
              const quote = { ...everything, lines, orderDiscountAmount: amount, gifts: giftValue ? [gift] : [] };
              const r = applyOnePromo(basket(qty), quote, { deliveryFee, giftValue });
              expect(won(r).length).toBeLessThanOrEqual(1);
              const goods = 8000 * qty;
              const free = lines[0]?.freeQty ?? 0;
              const best = Math.max(
                lines[0] ? (8000 - lines[0].unitPriceAfter) * qty + free * 8000 : 0,
                Math.min(amount, goods),
                giftValue,
                Math.max(0, deliveryFee - 1000) * qty,
              );
              const got =
                goods - r.subtotal +
                r.appliedLines.reduce((n, l) => n + l.freeQty * 8000, 0) +
                (r.quote.orderDiscountAmount ?? 0) +
                ((r.quote.gifts ?? []).length ? giftValue : 0) +
                (r.quote.shippingFeeOverride === null ? 0 : (deliveryFee - 1000) * qty);
              expect(got).toBe(best);
            }
          }
        }
      }
    }
  });
});
