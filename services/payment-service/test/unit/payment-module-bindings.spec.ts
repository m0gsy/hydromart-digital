import 'reflect-metadata';

import { PAYMENT_TOKENS } from '../../src/application/tokens';
import { CourierDepositHttpAdapter } from '../../src/infrastructure/http/courier-deposit.http.adapter';
import { PaymentModule } from '../../src/modules/payment.module';

describe('PaymentModule bindings', () => {
  // The deposit-lock port is @Optional in PaymentService: unbind it and the lock silently stops holding.
  it('binds the courier-deposit port to its HTTP adapter', () => {
    const providers = Reflect.getMetadata('providers', PaymentModule) as {
      provide?: unknown;
      useClass?: unknown;
    }[];
    const binding = providers.find((p) => p.provide === PAYMENT_TOKENS.CourierDeposit);
    expect(binding?.useClass).toBe(CourierDepositHttpAdapter);
  });
});
