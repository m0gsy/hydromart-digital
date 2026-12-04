// What a price or promo rule change WAS, as lines an owner can read ("Status: Nonaktif → Aktif").
// The audit rows already carry before/after in `metadata`; the screens never rendered it.
//
// ponytail: whitelist, not a generic differ. Only depot.pricing_rule.* and promo.rule.* are read, so
// the metadata of other actions (HR, personal data) cannot newly reach a screen by accident.
// Add an action here only after someone has reviewed what its metadata holds.
import { formatDate, formatDateTime, formatIDR } from '@/lib/format';

type T = (key: string) => string;
type Obj = Record<string, unknown>;

const PRICING_KEYS = [
  'adjustType', 'value', 'productId', 'daysOfWeek', 'startMinute', 'endMinute',
  'validFrom', 'validUntil', 'priority', 'active',
];
const PROMO_KEYS = [
  'name', 'kind', 'productId', 'categoryId', 'specialPrice', 'buyQty', 'getQty', 'shippingFeeOverride',
  'percentOff', 'minSubtotal', 'discountAmount', 'giftProductId', 'firstOrderOnly', 'validFrom',
  'validUntil', 'daysOfWeek', 'startTime', 'endTime', 'minQty', 'maxQty', 'channels', 'active',
];
const MONEY = new Set(['specialPrice', 'shippingFeeOverride', 'minSubtotal', 'discountAmount']);
const COUNT = new Set(['buyQty', 'getQty', 'minQty', 'maxQty', 'priority']);
const IDS = new Set(['productId', 'categoryId', 'giftProductId']);
const MINUS = '−';
const DASH = '—';

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const empty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
// Money and counts may arrive as Decimal strings.
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

function fmtValue(v: unknown, adjustType: unknown): string {
  const n = num(v);
  if (n === null) return DASH;
  const sign = n < 0 ? MINUS : '+';
  if (adjustType === 'PERCENT') return `${sign}${Math.abs(n)}%`;
  if (adjustType === 'FIXED') return `${sign}${formatIDR(Math.abs(n))}`;
  return formatIDR(n); // ABSOLUTE: the value IS the price
}

function fmt(key: string, v: unknown, side: Obj, pricing: boolean, t: T): string {
  const p = (k: string) => `hrFix.auditChange.${k}`;
  // An enum value this screen has no word for yet (a new promo kind, channel) reads as itself,
  // never as the dictionary path t() hands back for a missing key.
  const word = (k: string, raw: unknown) => {
    const got = t(p(k));
    return got && got !== p(k) ? got : String(raw);
  };
  if (key === 'value') return fmtValue(v, side.adjustType);
  if (key === 'active') return t(p(v ? 'active' : 'inactive'));
  if (key === 'firstOrderOnly') return t(p(v ? 'yes' : 'no'));
  if (key === 'adjustType' || key === 'kind') return empty(v) ? DASH : word(`${key}.${String(v)}`, v);
  if (key === 'channels') return Array.isArray(v) && v.length ? v.map((c) => word(`channel.${String(c)}`, c)).join(', ') : DASH;
  if (key === 'daysOfWeek') {
    const days = Array.isArray(v) ? v.filter((d): d is number => typeof d === 'number') : [];
    if (days.length === 0) return t(p('everyDay'));
    // Monday first: 0=Sun sorts last.
    const order = [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    return order.map((d) => word(`day.${d}`, d)).join(', ');
  }
  if (key === 'startMinute' || key === 'endMinute') {
    const n = num(v);
    if (n === null) return DASH;
    const hh = String(Math.floor(n / 60)).padStart(2, '0');
    return `${hh}:${String(n % 60).padStart(2, '0')}`;
  }
  if (key === 'validFrom' || key === 'validUntil') {
    return typeof v === 'string' && !Number.isNaN(new Date(v).getTime()) ? formatDate(v) : DASH;
  }
  if (MONEY.has(key)) {
    const n = num(v);
    return n === null ? DASH : formatIDR(n);
  }
  if (key === 'percentOff') {
    const n = num(v);
    return n === null ? DASH : `${n}%`;
  }
  if (COUNT.has(key)) return String(num(v) ?? DASH);
  if (IDS.has(key)) {
    if (empty(v)) return pricing ? t(p('allProducts')) : DASH;
    return `${t(p('idPrefix'))} ${String(v).slice(0, 8)}`;
  }
  return empty(v) ? DASH : String(v); // name, startTime, endTime
}

export function auditChanges(action: string, metadata: Obj | null, t: T): string[] {
  const pricing = action.startsWith('depot.pricing_rule.');
  if (!pricing && !action.startsWith('promo.rule.')) return [];
  const suffix = action.slice(action.lastIndexOf('.') + 1);
  const keys = pricing ? PRICING_KEYS : PROMO_KEYS;
  const label = (k: string) => t(`hrFix.auditChange.label.${k}`);

  if (suffix === 'updated') {
    if (!isObj(metadata) || !isObj(metadata.before) || !isObj(metadata.after)) return [];
    const { before, after } = metadata;
    const out: string[] = [];
    for (const k of keys) {
      // Compare what a reader would see, so "5000.00" vs 5000 is not a change.
      let a = fmt(k, before[k], before, pricing, t);
      let b = fmt(k, after[k], after, pricing, t);
      // A validity date is shown by day; a move within the same day would hide behind it.
      const ra = before[k];
      const rb = after[k];
      if (a === b && (k === 'validFrom' || k === 'validUntil') && typeof ra === 'string' && typeof rb === 'string') {
        const x = new Date(ra).getTime();
        const y = new Date(rb).getTime();
        if (Number.isFinite(x) && Number.isFinite(y) && x !== y) {
          a = formatDateTime(ra);
          b = formatDateTime(rb);
        }
      }
      if (a !== b) out.push(`${label(k)}: ${a} → ${b}`);
    }
    return out;
  }

  if (suffix !== 'created' && suffix !== 'deleted') return [];
  if (!isObj(metadata)) return [];
  const out: string[] = [];
  for (const k of keys) {
    if (k === 'name') continue; // already in the target
    const v = metadata[k];
    if (k === 'firstOrderOnly' ? v !== true : empty(v) && !(pricing && k === 'productId' && v === null)) continue;
    out.push(`${label(k)}: ${fmt(k, v, metadata, pricing, t)}`);
  }
  return out;
}
