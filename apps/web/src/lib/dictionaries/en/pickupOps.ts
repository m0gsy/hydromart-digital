// "Ambil sendiri" (self pick-up) in the Ops console. Mirrors ../id/pickupOps.ts key for key.
export const pickupOps = {
  badge: 'PICK-UP',
  channel: 'pick-up',
  exportColumn: 'Self pick-up',

  title: 'Hand over the order',
  readOnly:
    'The customer collects this order themselves. Depot counter staff hand it over.',
  checking: 'Checking the payment…',
  unrecordedTitle: 'Payment not recorded',
  unrecordedNote:
    'This order was handed over, but no payment is recorded for it. Record the payment here.',
  partialTitle: 'The goods were handed over, but the payment is not recorded',
  partialHint:
    'The order is finished. Only the money is left to record: try again. If it keeps failing, close and reopen this order.',

  emptiesLabel: 'Empty galons returned',
  emptiesHint:
    'How many empty galons did the customer bring back now? Enter 0 if none. At most {max}.',
  emptiesInvalid: 'Enter a whole number from 0 to {max}.',

  paid: 'Already paid. There is no money to collect.',
  pendingNote:
    'The {method} payment is still waiting for confirmation. Confirm it or mark it failed in the payment panel above, then check again.',
  recheck: 'Check again',

  total: 'Total',
  method: 'Payment method',
  cash: 'Cash',
  chooseMethod: 'Choose how the customer pays first: Cash, QRIS or Transfer.',
  methodOffHint:
    'A greyed-out method is not set up for this depot. Add the QRIS or bank account on the Depot page.',
  qrisAlt: "The depot's QRIS code for the customer to scan",
  accountHolder: 'a/n {name}',
  cashReceived: 'Cash received',
  cashShort: 'Short by {amount}.',
  stillShort: 'Still short',
  change: 'Change',

  handoverAction: 'Hand over',
  recordAction: 'Record payment',
  retryAction: 'Try recording again',
  confirmTitle: 'Hand over the order?',
  confirmMessage: 'Hand order {order} to the customer now? It will be marked completed.',
  recordConfirmTitle: 'Record the payment?',
  recordConfirmMessage: 'Record the {method} payment of {amount} for order {order}?',
  handedOver: 'Order {order} handed over.',
  handedOverPaid: 'Order {order} handed over, payment recorded.',
  paymentRecorded: 'Payment for {order} recorded.',

  noShift: 'Open a cashier shift on the Counter page first, then try again.',
  statusChanged:
    'The order status has changed; it may already be handed over or cancelled. Close and reopen this order.',
  handoverFailed: 'Could not hand the order over. Try again.',
  paymentFailed: 'Could not record the payment. Try again.',
};
