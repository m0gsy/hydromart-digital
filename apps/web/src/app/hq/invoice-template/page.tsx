'use client';

import { Article, Printer } from '@phosphor-icons/react';

import { HqPageHeader } from '@/components/hq/page-header';
import { Button, Card, Chip, ErrorState, Money, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { Order, Page, Payment, TaxSettings } from '@/lib/types';
import { formatAddress } from '@/lib/format';

// Design 24d — invoice/receipt print preview. Company identity + PPN come from the REAL
// tax settings (19f, payment-service); the previewed order (lines, number, date, subtotal)
// is the most recent real order (order-service staff queue). Only falls back to a "sample"
// badge when the network has no orders yet.
export default function HqInvoiceTemplatePage() {
  const { t } = useT();
  const latest = useAsync<Page<Order>>(() => api.get(endpoints.orders.manage({ limit: 1 }), true));
  const previewOrder = latest.data?.items[0] ?? null;
  // The settings the previewed order was sold under: a franchise depot may have its own.
  const taxDepotId = previewOrder?.depotId ?? null;
  const tax = useAsync<TaxSettings>(() => api.get(endpoints.tax.get(taxDepotId), true), [taxDepotId]);
  /*
   * CA-2-63: the LUNAS stamp was a hardcoded chip.
   *
   * It printed on whatever the preview happened to load — and the preview loads the NEWEST
   * order, which is the one least likely to be paid. An invoice template that always says
   * LUNAS is a template that certifies payment it knows nothing about, and this screen is
   * what the real invoice is printed from.
   *
   * `Order` carries no payment status; that truth lives in payment-service, so it is asked.
   */
  const payment = useAsync<Payment | null>(
    () =>
      previewOrder
        ? api
            .get<Payment>(endpoints.payments.forOrderStaff(previewOrder.id), true)
            .catch(() => null)
        : Promise.resolve(null),
    [previewOrder?.id],
  );

  if (tax.loading || latest.loading) return <Skeleton className="h-96 w-full" />;
  if (tax.error) return <ErrorState message={t('hq.tax.loadError')} onRetry={tax.reload} />;

  const settings = tax.data!;
  const order = previewOrder;
  const lines = order?.items ?? [];
  /*
   * CA-2-63: the invoice was built from `subtotal`, which is the goods alone.
   *
   * Delivery fee and discount were both missing, so the printed total was a number the
   * customer never paid — lower than the bill on a delivered order, higher than it on a
   * discounted one. `total` is what was charged, and an invoice states what was charged.
   */
  const gross = order?.total ?? 0;
  const rate = settings.ppnPercent / 100;
  // "termasuk pajak": total is the gross and PPN is extracted; else PPN is added on top.
  const ppn = settings.priceIncludesTax
    ? Math.round(gross - gross / (1 + rate))
    : Math.round(gross * rate);
  const net = settings.priceIncludesTax ? gross - ppn : gross;
  /*
   * CA-2-52. Two things, both about not stating a number nobody paid.
   *
   * The invoice total is what was CHARGED, full stop. The old `gross + ppn` branch printed
   * a total 11% above the amount the customer actually paid whenever "harga sudah termasuk
   * pajak" was off — an invoice for a settled order, stating a figure that never moved.
   *
   * And the whole tax block only prints once a rate has been set on purpose. The business
   * is not PKP (owner decision 2026-09-04), the shipped default is now 0, and a document
   * headed by an NPWP field with a PPN line on it is a faktur-shaped document. The screen
   * stays exactly where it is for the day the business registers.
   */
  const total = gross;
  const showsTax = settings.ppnPercent > 0;
  const invoiceNo = order
    ? order.orderNumber
    : settings.invoiceFormat
        .replace('{YYYY}', '2026')
        .replace('{MM}', '07')
        .replace('{SEQ}', '0142')
        .replace('{NNNN}', '0142');
  const invoiceDate = order
    ? new Date(order.createdAt).toLocaleDateString('id-ID', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      })
    : '16/07/2026';

  return (
    <div className="flex flex-col gap-6">
      <HqPageHeader
        icon={Article}
        title={t('hq.invoiceTemplate.title')}
        subtitle={t('hq.invoiceTemplate.subtitle')}
        stub={!order}
        action={
          <Button variant="secondary" onClick={() => window.print()}>
            <Printer size={16} weight="fill" />
            {t('hq.invoiceTemplate.print')}
          </Button>
        }
      />

      <Card className="mx-auto w-full max-w-2xl bg-white p-8 text-[#16282e]" elevated>
        <div className="flex items-start justify-between gap-4 border-b border-[#e9e7df] pb-5">
          <div>
            <p className="text-lg font-extrabold">{settings.companyName}</p>
            <p className="mt-1 max-w-xs text-xs text-[#64757c]">{settings.address}</p>
            {showsTax && (
              <p className="mt-1 text-xs text-[#64757c]">
                {t('hq.invoiceTemplate.npwp')}: {settings.npwp || '—'}
              </p>
            )}
          </div>
          <div className="text-right">
            {(() => {
              // A preview with no real order is a sample and says so; a real one shows the
              // status payment-service reports, or admits it could not be read.
              if (!order) return <Chip tone="outline">{t('hq.invoiceTemplate.sample')}</Chip>;
              if (payment.loading) return <Chip tone="outline">…</Chip>;
              const paid = payment.data?.status === 'PAID';
              return (
                <Chip tone={paid ? 'success' : 'amber'}>
                  {paid
                    ? t('hq.invoiceTemplate.paid')
                    : t('hq.invoiceTemplate.unpaid', {
                        status: payment.data?.status ?? t('hq.invoiceTemplate.statusUnknown'),
                      })}
                </Chip>
              );
            })()}
            <p className="mt-2 text-xs text-[#64757c]">{t('hq.invoiceTemplate.invoiceNo')}</p>
            <p className="font-mono text-sm font-bold">{invoiceNo}</p>
            <p className="mt-1 text-xs text-[#64757c]">
              {t('hq.invoiceTemplate.date')}: {invoiceDate}
            </p>
          </div>
        </div>

        <div className="py-4">
          <p className="text-xs font-bold uppercase tracking-wide text-[#64757c]">
            {t('hq.invoiceTemplate.billTo')}
          </p>
          {/* The one line on this preview that stayed invented. Everything around it —
              invoice number, date, line items — already branched to the real order, and
              the "contoh data" badge above already appears only when there ISN'T one. So
              a genuine order was billed to "Ibu Rina · Jl. Melati No. 8, Depok", with
              nothing on screen admitting it. The staff order queue returns the recipient
              and address unredacted (hq/orders renders the same fields), so there was
              never anything to fetch — only a line nobody had wired. */}
          <p className="mt-1 text-sm font-semibold">
            {order
              ? [order.recipientName, formatAddress(order)].filter(Boolean).join(' · ')
              : t('hq.invoiceTemplate.sampleCustomer')}
          </p>
        </div>

        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-[#e9e7df] text-left text-xs uppercase tracking-wide text-[#64757c]">
              <th className="py-2">{t('hq.invoiceTemplate.item')}</th>
              <th className="py-2 text-right">{t('hq.invoiceTemplate.qty')}</th>
              <th className="py-2 text-right">{t('hq.invoiceTemplate.price')}</th>
              <th className="py-2 text-right">{t('hq.invoiceTemplate.amount')}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id} className="border-b border-[#f0eee6]">
                <td className="py-2.5">{l.productName}</td>
                <td className="py-2.5 text-right tabular-nums">{l.quantity}</td>
                <td className="py-2.5 text-right tabular-nums">
                  <Money amount={l.unitPrice} />
                </td>
                <td className="py-2.5 text-right tabular-nums font-semibold">
                  <Money amount={l.lineTotal} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="ml-auto mt-4 flex w-full max-w-xs flex-col gap-1.5 text-sm">
          <div className="flex justify-between">
            <span className="text-[#64757c]">{t('hq.invoiceTemplate.subtotal')}</span>
            <Money amount={net} className="tabular-nums" />
          </div>
          {showsTax && (
            <div className="flex justify-between">
              <span className="text-[#64757c]">
                {t('hq.invoiceTemplate.ppn', { n: settings.ppnPercent })}
              </span>
              <Money amount={ppn} className="tabular-nums" />
            </div>
          )}
          <div className="mt-1 flex justify-between border-t border-[#e9e7df] pt-2 text-base font-extrabold">
            <span>{t('hq.invoiceTemplate.total')}</span>
            <Money amount={total} className="tabular-nums" />
          </div>
        </div>

        <p className="mt-6 text-center text-[11px] text-[#64757c]">
          {t('hq.invoiceTemplate.fromTax')}
        </p>
      </Card>
    </div>
  );
}
