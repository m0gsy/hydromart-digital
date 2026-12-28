// Mirror of id/errors.ts — see there for why this is keyed by server error code.
export const errors = {
  byCode: {
    AUTH_CUSTOMER_NOT_FOUND: 'No account is registered with this number.',
    AUTH_INVALID_PHONE: 'That is not a valid Indonesian mobile number. Example: 081234567890.',
    AUTH_PHONE_TAKEN: 'This number is already registered. Please sign in.',
    AUTH_EMAIL_TAKEN: 'This email is already used by another account.',
    AUTH_OTP_INVALID: 'That verification code is wrong.',
    AUTH_OTP_EXPIRED: 'That verification code has expired. Request a new one.',
    AUTH_OTP_MAX_ATTEMPTS: 'Too many attempts. Request a new code.',
    AUTH_PHONE_CHANGE_PROOF_REQUIRED: 'Enter the code from your old number too.',
    AUTH_OLD_PHONE_CODE_INVALID: 'The code from your old number is wrong or has expired.',
    AUTH_TOTP_INVALID: 'That code is wrong or was already used. Wait for the next one in your authenticator app.',
    AUTH_TOTP_LOCKED: 'Too many wrong authenticator codes. Try again in 15 minutes.',
    AUTH_AGE_STATEMENT_REQUIRED:
      'First confirm that you are 18 or older, or that your parent or guardian allows it.',
    PDP_ALREADY_RESTRICTED: 'The use of your data is already limited.',
    PDP_PROMOTIONS_WHILE_RESTRICTED:
      'The use of your data is limited, so promotions stay off. End that limit first, under My personal data.',
    AUTH_OTP_COOLDOWN: 'A new code can be requested shortly. Check the SMS already sent first.',
    AUTH_OTP_UNDELIVERABLE: 'The code could not be sent right now. Try again.',
    AUTH_ACCOUNT_PENDING_VERIFICATION:
      'This number is registered but not verified yet. We are sending a new code.',
    AUTH_ACCOUNT_NOT_ACTIVE: 'This account is not active. Contact Hydromart support.',
    AUTH_NOT_STAFF:
      'This number is not registered as Hydromart staff. Ask HR to check the phone number on your employee record.',
    AUTH_STAFF_ACCOUNT:
      'This number belongs to a staff account. Sign in with the Hydromart Ops app.',
    // CA-3-36: see id/errors.ts — one entry answers both the gateway and every Nest service.
    RATE_LIMITED: 'Too many requests right now. Wait a moment and try again.',
    RATE_LIMITED_OTP: 'Too many code requests. Wait a moment, then ask for a new one.',
    ORDER_CATALOG_UNAVAILABLE:
      'The product catalogue is busy right now. Wait a moment and try again.',
    // A 22003 overflow, any service (AllExceptionsFilter).
    NUMBER_OUT_OF_RANGE: 'A number is larger than this field can hold. Check the amounts entered.',
    INVENTORY_QUANTITY_OUT_OF_RANGE: 'The stock quantity is too large. Check the number entered.',
    CUSTOMER_ADDRESS_NOT_FOUND: 'This address no longer exists. Reload your addresses.',
    CUSTOMER_ADDRESS_LIMIT: 'Your address list is full. Delete one first.',
    CUSTOMER_PRIMARY_ADDRESS_CONFLICT: 'Your main address was just changed. Try again.',
    ORDER_OUT_OF_SERVICE_AREA: 'This address is outside every depot we deliver from.',
    ORDER_DEPOT_UNAVAILABLE: 'That depot is not available right now. Pick another, or try again later.',
    ORDER_INSUFFICIENT_STOCK:
      'The depot does not have enough stock of some items. Lower the quantity or try again later.',
    ORDER_PRODUCT_UNAVAILABLE:
      'One of the products in your cart is no longer available. Remove it, then try again.',
    ORDER_NOT_CANCELLABLE: 'This order is already too far along to be cancelled.',
    ORDER_NOT_REVIEWABLE: 'This order cannot be reviewed yet. Reviews open once the order arrives.',
    VOUCHER_NOT_FOUND: 'Voucher not found. Check the code and try again.',
    VOUCHER_INACTIVE: 'This voucher is no longer active.',
    VOUCHER_NOT_STARTED: 'This voucher is not valid yet.',
    VOUCHER_EXPIRED: 'This voucher has expired.',
    VOUCHER_MIN_SPEND: 'Your order has not reached the minimum spend for this voucher.',
    VOUCHER_USAGE_EXCEEDED: 'This voucher has reached its usage limit.',
    VOUCHER_CUSTOMER_LIMIT: 'You have already used this voucher the maximum number of times.',
    VOUCHER_BUDGET_EXHAUSTED: 'This voucher has used up its discount budget.',
  },
  missingRouteId: 'This page was opened without the record it needs. Go back and pick one.',
  sessionLocked: 'Your session is not unlocked. Open it with your fingerprint or PIN to continue.',
  geo: {
    denied: 'Location access denied. Allow location for this app in Settings, then try again.',
    unavailable: 'Could not get a location. Turn on Location/GPS on your device, then try again.',
    timeout: 'No location signal yet. Try again somewhere more open.',
    unsupported: 'This device does not support location.',
    mocked: 'A fake location was detected. Turn off the fake GPS app and try again.',
  },
  offline: {
    staleDepot:
      'You have been moved to another depot. This record was made for your previous depot and cannot be sent; delete it and record it again.',
    sendFailed: 'Could not send',
  },
  address: {
    required: 'Fill in every required field.',
    latitudeRange: 'Invalid map pin: latitude must be between -90 and 90.',
    longitudeRange: 'Invalid map pin: longitude must be between -180 and 180.',
  },
};
