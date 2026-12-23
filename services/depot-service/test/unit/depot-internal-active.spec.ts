import { NotFoundException } from '@nestjs/common';

import { DepotController } from '../../src/modules/depot.controller';

const DEPOT = '11111111-1111-1111-1111-111111111111';

describe('GET depots/internal/:id/active', () => {
  function controller(get: jest.Mock) {
    return new DepotController({ get } as never, {} as never);
  }

  it('says whether the depot is open, without hiding a closed one', async () => {
    const get = jest.fn().mockResolvedValueOnce({ active: true }).mockResolvedValueOnce({ active: false });
    const c = controller(get);
    await expect(c.internalActive(DEPOT)).resolves.toEqual({ active: true });
    await expect(c.internalActive(DEPOT)).resolves.toEqual({ active: false });
    // `false` = include inactive: a closed depot must be ANSWERED, not 404.
    expect(get).toHaveBeenCalledWith(DEPOT, false);
  });

  // hr-service centres an attendance fence on these when HR placed no point of its own.
  it('names the depot and says where it stands', async () => {
    const c = controller(
      jest.fn().mockResolvedValue({ active: true, name: 'Galaxy', lat: -6.2615, lng: 106.9371, code: 'GLX' }),
    );
    await expect(c.internalActive(DEPOT)).resolves.toEqual({
      active: true,
      name: 'Galaxy',
      code: 'GLX',
      lat: -6.2615,
      lng: 106.9371,
    });
  });

  it('lets a depot that does not exist be a 404', async () => {
    const c = controller(jest.fn().mockRejectedValue(new NotFoundException('Depot tidak ditemukan')));
    await expect(c.internalActive(DEPOT)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// HD-4: the pay card on a WhatsApp order's tracking page.
describe('GET depots/internal/:id/qris', () => {
  const controller = (get: jest.Mock) => new DepotController({ get } as never, {} as never);

  it("answers an open depot's QRIS and nothing about its bank account", async () => {
    const get = jest.fn().mockResolvedValue({
      active: true,
      paymentQrisImageUrl: 'https://f.invalid/q.png',
      paymentBankAccountNumber: '1234567890',
    });
    await expect(controller(get).internalQris(DEPOT)).resolves.toEqual({
      qrisImageUrl: 'https://f.invalid/q.png',
    });
    // `true` = active only: a closed depot is a 404, never a code to pay.
    expect(get).toHaveBeenCalledWith(DEPOT, true);
  });

  it.each([null, '', '  '])('answers null for a depot without a QRIS (%p)', async (url) => {
    const get = jest.fn().mockResolvedValue({ active: true, paymentQrisImageUrl: url });
    await expect(controller(get).internalQris(DEPOT)).resolves.toEqual({ qrisImageUrl: null });
  });

  it('lets a closed or unknown depot be a 404', async () => {
    const get = jest.fn().mockRejectedValue(new NotFoundException('Depot tidak ditemukan'));
    await expect(controller(get).internalQris(DEPOT)).rejects.toBeInstanceOf(NotFoundException);
  });
});
