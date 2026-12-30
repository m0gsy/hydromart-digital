import { Injectable, Logger } from '@nestjs/common';

import { ClosingSourcesPort } from '../../application/ports/closing-sources.port';
import { DepotConfigService } from '../../config/depot-config.service';
import {
  CourierDeposit,
  MoneyRow,
  PendingClaim,
  PendingKasbon,
  SalesMeter,
  SalesNota,
  SalesNotaItem,
} from '../../domain/closing';

type Row = Record<string, unknown>;

/** A finite, non-negative number (rupiah, a quantity, a count). Anything else is not a figure. */
const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const text = (v: unknown): v is string => typeof v === 'string';
const instant = (v: unknown): v is string => text(v) && !Number.isNaN(Date.parse(v));
const flag = (v: unknown): v is boolean => typeof v === 'boolean';
const textOrNull = (v: unknown): v is string | null => v === null || text(v);
const instantOrNull = (v: unknown): v is string | null => v === null || instant(v);
/** A meter figure: it may be negative (a variance), but it must be a number or a plain null. */
const numberOrNull = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && Number.isFinite(v));
const record = (v: unknown): Row | null => (v !== null && typeof v === 'object' ? (v as Row) : null);

/** Every element parsed, or `null` for the whole list: one bad row would make a wrong total. */
function list<T>(v: unknown, parse: (row: Row) => T | null): T[] | null {
  if (!Array.isArray(v)) return null;
  const out: T[] = [];
  for (const element of v) {
    const row = record(element);
    const parsed = row && parse(row);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

// Each parser builds a new object field by field, so nothing extra a producer sends can end up
// in a stored report.

function item(r: Row): SalesNotaItem | null {
  const { productName, unitPriceIdr, quantity, lineTotalIdr, isGallon } = r;
  return text(productName) &&
    amount(unitPriceIdr) &&
    amount(quantity) &&
    amount(lineTotalIdr) &&
    flag(isGallon)
    ? { productName, unitPriceIdr, quantity, lineTotalIdr, isGallon }
    : null;
}

function nota(r: Row): SalesNota | null {
  const { id, orderNumber, createdAt, status, countsAsSale, voidReason, isWalkIn, isPickup } = r;
  const { customerId, recipientName, cashierId, cashierName, driverId, driverName } = r;
  const { subtotalIdr, deliveryFeeIdr, discountIdr, totalIdr } = r;
  const items = list(r.items, item);
  return items &&
    text(id) &&
    text(orderNumber) &&
    instant(createdAt) &&
    text(status) &&
    flag(countsAsSale) &&
    textOrNull(voidReason) &&
    flag(isWalkIn) &&
    flag(isPickup) &&
    text(customerId) &&
    text(recipientName) &&
    textOrNull(cashierId) &&
    textOrNull(cashierName) &&
    textOrNull(driverId) &&
    textOrNull(driverName) &&
    amount(subtotalIdr) &&
    amount(deliveryFeeIdr) &&
    amount(discountIdr) &&
    amount(totalIdr)
    ? {
        id,
        orderNumber,
        createdAt,
        status,
        countsAsSale,
        voidReason,
        isWalkIn,
        isPickup,
        customerId,
        recipientName,
        cashierId,
        cashierName,
        driverId,
        driverName,
        subtotalIdr,
        deliveryFeeIdr,
        discountIdr,
        totalIdr,
        items,
      }
    : null;
}

function reading(r: Row): SalesMeter['reading'] {
  const { openingM3, closingM3, openedAt, closedAt, openingTankPct, closingTankPct } = r;
  return amount(openingM3) &&
    numberOrNull(closingM3) &&
    instant(openedAt) &&
    instantOrNull(closedAt) &&
    numberOrNull(openingTankPct) &&
    numberOrNull(closingTankPct)
    ? { openingM3, closingM3, openedAt, closedAt, openingTankPct, closingTankPct }
    : null;
}

function meter(r: Row): SalesMeter | null {
  const { meterLiters, varianceLiters, varianceGallons, varianceIdr } = r;
  const { referenceVolumeMl, overTolerance, gallonsSold, openedByName, closedByName } = r;
  const levelPct = record(r.tank)?.levelPct;
  // No reading is an answer (the meter was not read); a reading that does not parse is not.
  const raw = record(r.reading);
  const read = raw && reading(raw);
  if (r.reading !== null && !read) return null;
  return numberOrNull(meterLiters) &&
    numberOrNull(varianceLiters) &&
    numberOrNull(varianceGallons) &&
    numberOrNull(varianceIdr) &&
    amount(referenceVolumeMl) &&
    flag(overTolerance) &&
    amount(gallonsSold) &&
    numberOrNull(levelPct) &&
    textOrNull(openedByName) &&
    textOrNull(closedByName)
    ? {
        reading: read,
        meterLiters,
        varianceLiters,
        varianceGallons,
        varianceIdr,
        referenceVolumeMl,
        overTolerance,
        gallonsSold,
        tank: { levelPct },
        openedByName,
        closedByName,
      }
    : null;
}

function moneyRow(r: Row): MoneyRow | null {
  const { orderId, channel, method, amountIdr, count, paidAt } = r;
  return text(orderId) &&
    (channel === 'counter' || channel === 'delivery') &&
    text(method) &&
    amount(amountIdr) &&
    amount(count) &&
    instant(paidAt)
    ? { orderId, channel, method, amountIdr, count, paidAt }
    : null;
}

function refundRow(r: Row): { orderId: string; refundedIdr: number } | null {
  const { orderId, amountIdr } = r;
  return text(orderId) && amount(amountIdr) ? { orderId, refundedIdr: amountIdr } : null;
}

function claim(r: Row): PendingClaim | null {
  const { id, category, amountIdr, description, courierId, createdAt } = r;
  return text(id) &&
    text(category) &&
    amount(amountIdr) &&
    text(description) &&
    text(courierId) &&
    instant(createdAt)
    ? { id, category, amountIdr, description, courierId, createdAt }
    : null;
}

function kasbon(r: Row): PendingKasbon | null {
  const { id, employeeName, amountIdr, createdAt } = r;
  return text(id) && textOrNull(employeeName) && amount(amountIdr) && instant(createdAt)
    ? { id, employeeName, amountIdr, createdAt }
    : null;
}

function deposit(r: Row): CourierDeposit | null {
  const { driverId, expectedIdr, depositedIdr, shortfallIdr, settlements } = r;
  return text(driverId) &&
    amount(expectedIdr) &&
    amount(depositedIdr) &&
    amount(shortfallIdr) &&
    amount(settlements)
    ? { driverId, expectedIdr, depositedIdr, shortfallIdr, settlements }
    : null;
}

function salesCount(r: Row): { depotId: string; orders: number } | null {
  const { depotId, orders } = r;
  return text(depotId) && amount(orders) ? { depotId, orders } : null;
}

function pending<T>(body: unknown, parse: (row: Row) => T | null): { items: T[]; truncated: boolean } | null {
  const items = list(record(body)?.items, parse);
  const truncated = record(body)?.truncated;
  return items && flag(truncated) ? { items, truncated } : null;
}

/**
 * Reads the closing report's sources from their internal endpoints, authenticated by the shared
 * INTERNAL_SERVICE_KEY (the gateway strips that header inbound, so it only ever travels
 * service-to-service).
 *
 * Fails SOFT to `null`, and a body that is not exactly usable counts as a failure: one row with
 * a missing amount would otherwise be summed as a wrong total.
 */
@Injectable()
export class ClosingSourcesHttpAdapter implements ClosingSourcesPort {
  private static readonly TIMEOUT_MS = 5000;
  private readonly logger = new Logger(ClosingSourcesHttpAdapter.name);

  constructor(private readonly config: DepotConfigService) {}

  sales(depotId: string, date: string): Promise<{ notas: SalesNota[]; meter: SalesMeter } | null> {
    return this.read(
      this.config.orderServiceUrl,
      'reports/internal/closing-sales',
      { query: { depotId, date } },
      (body) => {
        const day = record(body);
        const notas = list(day?.notas, nota);
        const rawMeter = record(day?.meter);
        const parsedMeter = rawMeter && meter(rawMeter);
        if (!day || !notas || !parsedMeter || !flag(day.truncated)) return null;
        // The answer names the day it is for. Another depot's or another day's notas, however
        // well formed, are not this report's: refuse them rather than add them up.
        if (!text(day.depotId) || day.depotId.toLowerCase() !== depotId.toLowerCase() || day.date !== date) {
          throw new Error('answered for another depot or day');
        }
        // A cut day is not the day: its totals would be short.
        if (day.truncated) throw new Error('cut the day short (truncated)');
        return { notas, meter: parsedMeter };
      },
    );
  }

  money(depotId: string, from: Date, to: Date): Promise<MoneyRow[] | null> {
    return this.read(
      this.config.paymentServiceUrl,
      'payments/internal/depot-money-rows',
      { query: { depotId, from: from.toISOString(), to: to.toISOString() } },
      (body) => list(record(body)?.rows, moneyRow),
    );
  }

  refunds(depotId: string, from: Date, to: Date): Promise<{ orderId: string; refundedIdr: number }[] | null> {
    return this.read(
      this.config.paymentServiceUrl,
      // Not `depot-refunds-by-order`: that one reads counter payments only, and a delivery
      // order's refund (a payment that names no depot) would never be listed.
      'payments/internal/depot-refund-rows',
      { query: { depotId, from: from.toISOString(), to: to.toISOString() } },
      (body) => {
        const rows = list(record(body)?.rows, refundRow);
        if (!rows) return null;
        // One line per order: a refund of a nota paid by two methods is still one nota's refund.
        const byOrder = new Map<string, number>();
        for (const r of rows) byOrder.set(r.orderId, (byOrder.get(r.orderId) ?? 0) + r.refundedIdr);
        return [...byOrder].map(([orderId, refundedIdr]) => ({ orderId, refundedIdr }));
      },
    );
  }

  pendingClaims(depotId: string): Promise<{ items: PendingClaim[]; truncated: boolean } | null> {
    return this.read(
      this.config.payoutServiceUrl,
      'expenses/internal/pending',
      { query: { depotId } },
      (body) => pending(body, claim),
    );
  }

  pendingKasbon(depotId: string): Promise<{ items: PendingKasbon[]; truncated: boolean } | null> {
    return this.read(
      this.config.hrServiceUrl,
      'loan-requests/internal/pending',
      { query: { depotId } },
      (body) => pending(body, kasbon),
    );
  }

  async agenAmong(customerIds: readonly string[]): Promise<string[] | null> {
    const asked = [...new Set(customerIds)];
    if (asked.length === 0) return [];
    return this.read(
      this.config.customerServiceUrl,
      'customers/internal/reseller/among',
      { body: { customerIds: asked } },
      (body) => {
        const ids = record(body)?.customerIds;
        if (!Array.isArray(ids) || !ids.every(text)) return null;
        const agen = new Set(ids);
        return asked.filter((id) => agen.has(id));
      },
    );
  }

  courierDeposits(depotId: string, from: Date, to: Date): Promise<CourierDeposit[] | null> {
    return this.read(
      this.config.deliveryServiceUrl,
      'settlements/internal/by-courier',
      { query: { depotId, from: from.toISOString(), to: to.toISOString() } },
      (body) => list(record(body)?.items, deposit),
    );
  }

  async soldDepots(depotIds: readonly string[], from: Date, to: Date): Promise<string[] | null> {
    const sold: string[] = [];
    // order-service takes at most 100 depot ids a call.
    for (let at = 0; at < depotIds.length; at += 100) {
      const asked = depotIds.slice(at, at + 100);
      const found = await this.read(
        this.config.orderServiceUrl,
        'reports/internal/depot-sales-summary',
        { query: { depotIds: asked.join(','), from: from.toISOString(), to: to.toISOString() } },
        (body) => list(record(body)?.items, salesCount),
      );
      // One unread chunk and the answer is not "these sold": the rest would read as closed.
      if (!found) return null;
      // A depot with only cancelled orders is listed with none: it sold nothing.
      const selling = new Set(found.filter((r) => r.orders > 0).map((r) => r.depotId.toLowerCase()));
      sold.push(...asked.filter((id) => selling.has(id.toLowerCase())));
    }
    return sold;
  }

  /** A GET with `query`, or a POST with `body`. `parse` answers null for an unusable response. */
  private async read<T>(
    baseUrl: string,
    path: string,
    request: { query?: Record<string, string>; body?: unknown },
    parse: (body: unknown) => T | null,
  ): Promise<T | null> {
    const key = this.config.internalServiceKey;
    if (!baseUrl || !key) {
      this.logger.warn(`Closing report: ${path} is not configured`);
      return null;
    }
    const query = request.query ? `?${new URLSearchParams(request.query).toString()}` : '';
    const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/${path}${query}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ClosingSourcesHttpAdapter.TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        ...(request.body === undefined
          ? { method: 'GET', headers: { 'x-internal-key': key } }
          : {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-internal-key': key },
              body: JSON.stringify(request.body),
            }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`responded ${res.status}`);
      const parsed = parse((await res.json()) as unknown);
      if (parsed === null) throw new Error('returned an unusable body');
      return parsed;
    } catch (error) {
      this.logger.warn(`Closing report: ${path} unavailable: ${(error as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
