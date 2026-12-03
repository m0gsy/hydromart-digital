import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UpdateOrderStatusDto } from '../../src/modules/dto/order.dto';

// D1: the platform pipe whitelists with forbidNonWhitelisted, so the field must be declared.
describe('UpdateOrderStatusDto.holdRefund', () => {
  const check = (body: object) =>
    validate(plainToInstance(UpdateOrderStatusDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

  it('accepts holdRefund: true on the status PATCH', async () => {
    expect(await check({ status: 'CANCELLED', holdRefund: true })).toHaveLength(0);
  });

  it('rejects a non-boolean holdRefund', async () => {
    expect(await check({ status: 'CANCELLED', holdRefund: 'yes' })).not.toHaveLength(0);
  });
});
