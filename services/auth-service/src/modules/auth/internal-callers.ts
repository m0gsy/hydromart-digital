/**
 * Every service that shows a person's name or has to leave a restricted customer alone. Not the
 * gateway and not the scheduler: neither has a reason to read who somebody is.
 */
export const BACKEND_SERVICES = [
  'admin',
  'auth',
  'crm',
  'customer',
  'dashboard',
  'delivery',
  'depot',
  'forecast',
  'hr',
  'loyalty',
  'order',
  'payment',
  'payout',
  'product',
  'promo',
  'recommendation',
  'referral',
];
