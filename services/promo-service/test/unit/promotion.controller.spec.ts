import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser, Role } from '@hydromart/platform';
import { plainToInstance } from 'class-transformer';

import { PromotionController } from '../../src/modules/promotion.controller';
import { PromotionService } from '../../src/application/services/promotion.service';
import { CreatePromotionDto, UpdatePromotionDto } from '../../src/modules/dto/promotion.dto';

const OWN = '6f1c0812-3456-4789-8abc-0000000000d1';
const OTHER = '6f1c0812-3456-4789-8abc-0000000000d2';
const owner = { sub: 'owner-1', role: Role.FRANCHISE_OWNER, depotIds: [OWN] } as unknown as AuthenticatedUser;
const marketing = { sub: 'm-1', role: Role.MARKETING } as AuthenticatedUser;

describe('PromotionController', () => {
  const promotions = {
    listActive: jest.fn().mockResolvedValue([{ id: 'p1' }]),
    listAll: jest.fn().mockResolvedValue([{ id: 'p1' }, { id: 'p2' }]),
    create: jest.fn().mockResolvedValue({ id: 'p3' }),
    update: jest.fn().mockResolvedValue({ id: 'p1' }),
    remove: jest.fn().mockResolvedValue(undefined),
    getById: jest.fn().mockResolvedValue({ id: 'p1', depotId: null }),
    analytics: jest.fn().mockResolvedValue({ promotionId: 'p1', totalUses: 0 }),
  };
  const storage = { put: jest.fn().mockResolvedValue({ url: 'https://cdn/promotions/x.png', key: 'promotions/x.png' }) };
  const controller = new PromotionController(
    promotions as unknown as PromotionService,
    storage as never,
  );

  afterEach(() => jest.clearAllMocks());

  it('listActive delegates', async () => {
    await controller.listActive();
    expect(promotions.listActive).toHaveBeenCalledWith(expect.any(Date), undefined);
    await controller.listActive(OWN);
    expect(promotions.listActive).toHaveBeenLastCalledWith(expect.any(Date), OWN);
  });

  it('listAll delegates', async () => {
    await controller.listAll(marketing);
    expect(promotions.listAll).toHaveBeenCalledWith(undefined);
    await controller.listAll(marketing, OWN);
    expect(promotions.listAll).toHaveBeenLastCalledWith([OWN]);
  });

  // Owner, 2026-12-29: a franchise owner writes the banners of their own depot. One of no depot is shown
  // by every depot, so it is not theirs.
  describe('a franchise owner', () => {
    it('lists the banners of their own depots, and is refused another depot', async () => {
      await controller.listAll(owner);
      expect(promotions.listAll).toHaveBeenLastCalledWith([OWN]);
      expect(() => controller.listAll(owner, OTHER)).toThrow(ForbiddenException);
    });

    it('makes a banner for their own depot only', async () => {
      const dto = { title: 'Diskon Jumat' } as CreatePromotionDto;
      await controller.create({ ...dto, depotId: OWN }, owner);
      expect(promotions.create).toHaveBeenCalledWith(expect.objectContaining({ depotId: OWN }));
      promotions.create.mockClear();
      expect(() => controller.create({ ...dto, depotId: OTHER }, owner)).toThrow(ForbiddenException);
      expect(() => controller.create(dto, owner)).toThrow(ForbiddenException);
      expect(promotions.create).not.toHaveBeenCalled();
    });

    it.each([
      ['theirs', OWN, true],
      ['another depot’s', OTHER, false],
      ['the network’s', null, false],
    ])('changes and deletes a banner that is %s', async (_name, depotId, allowed) => {
      promotions.getById.mockResolvedValue({ id: 'p1', depotId });
      for (const write of [
        () => controller.update('p1', { title: 'x' }, owner),
        () => controller.remove('p1', owner),
      ]) {
        if (allowed) await write();
        else await expect(write()).rejects.toThrow(ForbiddenException);
      }
      expect(promotions.update).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(promotions.remove).toHaveBeenCalledTimes(allowed ? 1 : 0);
    });
  });

  it('analytics delegates and maps the response DTO', async () => {
    const result = await (
      controller as unknown as {
        analytics(
          user: unknown,
          id: string,
        ): Promise<{ promotionId: string; totalUses: number }>;
      }
    ).analytics({ sub: 'h', role: 'HEAD_OFFICE' }, 'p1');
    // The caller's role travels with the read: it decides whether customer names come back.
    expect(promotions.analytics).toHaveBeenCalledWith(
      'p1',
      expect.any(Date),
      undefined,
      'HEAD_OFFICE',
    );
    // PRM-2: a kepala depot's analytics carry its depot.
    await (
      controller as unknown as { analytics(user: unknown, id: string): Promise<unknown> }
    ).analytics({ sub: 'k', role: 'KEPALA_DEPOT', depotId: 'd1' }, 'p1');
    expect(promotions.analytics).toHaveBeenLastCalledWith(
      'p1',
      expect.any(Date),
      ['d1'],
      'KEPALA_DEPOT',
    );
    expect(result).toMatchObject({ promotionId: 'p1', totalUses: 0 });
  });

  it('create maps full dto and parses dates', async () => {
    await controller.create({
      title: 'Sale',
      subtitle: 'Big',
      imageUrl: 'http://img',
      ctaLabel: 'Go',
      ctaHref: 'http://go',
      voucherCode: 'HEMAT',
      sortOrder: 5,
      startsAt: '2026-01-01T00:00:00.000Z',
      endsAt: '2026-02-01T00:00:00.000Z',
    } as unknown as CreatePromotionDto, marketing);
    expect(promotions.create).toHaveBeenCalledWith({
      title: 'Sale',
      subtitle: 'Big',
      imageUrl: 'http://img',
      ctaLabel: 'Go',
      ctaHref: 'http://go',
      voucherCode: 'HEMAT',
      sortOrder: 5,
      startsAt: new Date('2026-01-01T00:00:00.000Z'),
      endsAt: new Date('2026-02-01T00:00:00.000Z'),
      depotId: null,
    });
  });

  it('create applies null/zero fallbacks for omitted optional fields', async () => {
    await controller.create({ title: 'Bare' } as unknown as CreatePromotionDto, marketing);
    expect(promotions.create).toHaveBeenCalledWith({
      title: 'Bare',
      subtitle: null,
      imageUrl: null,
      ctaLabel: null,
      ctaHref: null,
      voucherCode: null,
      sortOrder: 0,
      startsAt: null,
      endsAt: null,
      depotId: null,
    });
  });

  it('update passes patch through and parses provided dates', async () => {
    await controller.update('id-1', {
      title: 'New',
      active: false,
      startsAt: '2026-03-01T00:00:00.000Z',
    } as unknown as UpdatePromotionDto, marketing);
    expect(promotions.update).toHaveBeenCalledWith('id-1', {
      title: 'New',
      subtitle: undefined,
      imageUrl: undefined,
      ctaLabel: undefined,
      ctaHref: undefined,
      voucherCode: undefined,
      sortOrder: undefined,
      active: false,
      startsAt: new Date('2026-03-01T00:00:00.000Z'),
      endsAt: undefined,
      // CA-2-53: the version travels beside the body; this call names none.
    }, undefined);
  });

  it('remove delegates with the id', async () => {
    await controller.remove('id-9', marketing);
    expect(promotions.remove).toHaveBeenCalledWith('id-9');
  });

  it('CreatePromotionDto coerces sortOrder via @Type', () => {
    const dto = plainToInstance(CreatePromotionDto, { title: 'Sale', sortOrder: '3' });
    expect(dto.sortOrder).toBe(3);
  });

  // Item 8 (2026 evaluation list): the banner image went from a plain URL text field
  // to an upload, same trust-the-bytes rule depot/customer-service's uploads already follow.
  describe('uploadImage', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

    it('sniffs the bytes and stores under promotions/, returning the URL', async () => {
      const result = await controller.uploadImage({ buffer: png, size: png.length });
      expect(storage.put).toHaveBeenCalledWith(
        expect.objectContaining({ body: png, contentType: 'image/png', ext: 'png' }),
      );
      expect(result).toEqual({ url: 'https://cdn/promotions/x.png' });
    });

    it('refuses when no file was sent', async () => {
      await expect(controller.uploadImage(undefined)).rejects.toThrow('file is required');
    });

    it('refuses a file whose bytes are not jpeg/png/webp, whatever its claimed type', async () => {
      const notAnImage = Buffer.from('<script>alert(1)</script>          ');
      await expect(
        controller.uploadImage({ buffer: notAnImage, size: notAnImage.length }),
      ).rejects.toThrow('unsupported file type');
    });

    it('refuses a file over 5MB before ever sniffing it', async () => {
      const big = { buffer: png, size: 5 * 1024 * 1024 + 1 };
      await expect(controller.uploadImage(big)).rejects.toThrow('exceeds 5MB');
    });

    it('turns a storage failure into a 503 rather than leaking the underlying error', async () => {
      storage.put.mockRejectedValueOnce(new Error('bucket unreachable'));
      await expect(controller.uploadImage({ buffer: png, size: png.length })).rejects.toThrow(
        'Penyimpanan gambar sedang tidak tersedia',
      );
    });
  });
});
