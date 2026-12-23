// #34 — public order-tracking page. Mirrors id/track.ts exactly.
export const track = {
  title: 'Track Order',
  noToken: 'No tracking number',
  noTokenBody: 'This link is incomplete. Ask the depot for a fresh tracking link.',
  notFound: 'Link not found',
  notFoundBody: 'This link is no longer valid, or was typed wrong. Ask the depot for a fresh one.',
  eta: 'Estimated arrival around {time}',
  deliveredBy: 'Delivered by {name}',
  history: 'Status history',
  // HD-4: the QRIS pay card of a WhatsApp order.
  qrisTitle: 'Pay by QRIS',
  qrisBody: "Scan this depot's QRIS, pay {amount}, then upload a photo of the receipt here.",
  qrisAlt: 'Depot QRIS',
  proofPick: 'Upload receipt',
  proofUploading: 'Uploading…',
  proofSent:
    'Receipt sent. The depot checks your payment, then accepts the order. Wrong photo? Reply to the Hydromart WhatsApp chat and type 4 for CS.',
  proofKept:
    'This order was cancelled. Your receipt is kept; reply to the Hydromart WhatsApp chat and type 4 for CS to get your money back.',
  proofFailed: 'The receipt was not sent. Try again.',
};
