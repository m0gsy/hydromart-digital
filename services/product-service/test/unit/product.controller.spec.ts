import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser, Role } from '@hydromart/platform';
import { ProductController } from '../../src/modules/product.controller';
import { ProductService } from '../../src/application/services/product.service';
import {
  BrowseProductsQueryDto,
  CreateProductDto,
  UpdateProductDto,
} from '../../src/modules/dto/product.dto';

const OWN = '6f1c0812-3456-4789-8abc-0000000000d1';
const OTHER = '6f1c0812-3456-4789-8abc-0000000000d2';
const owner = { sub: 'owner-1', role: Role.FRANCHISE_OWNER, depotIds: [OWN] } as unknown as AuthenticatedUser;
const hq = { sub: 'staff-1', role: Role.HEAD_OFFICE } as AuthenticatedUser;

describe('ProductController', () => {
  const service = {
    browse: jest.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 }),
    get: jest.fn().mockResolvedValue({ id: 'p1' }),
    create: jest.fn().mockResolvedValue({ id: 'p1' }),
    update: jest.fn().mockResolvedValue({ id: 'p1' }),
    deactivate: jest.fn().mockResolvedValue({ id: 'p1' }),
    byIds: jest.fn().mockResolvedValue([]),
    // PRD-1: the recorded base-price moves for one product.
    priceHistory: jest.fn().mockResolvedValue([]),
  };
  const controller = new ProductController(service as unknown as ProductService);

  afterEach(() => jest.clearAllMocks());

  it('browse delegates query with activeOnly=true', async () => {
    const query: BrowseProductsQueryDto = { page: 2, limit: 10 };
    await controller.browse(query);
    expect(service.browse).toHaveBeenCalledWith(query, true);
  });

  // The console's only product list. If this ever filtered to active products the
  // operator would lose sight of anything deactivated, with no way to switch it back.
  it('browseAll delegates query with activeOnly=false', async () => {
    const query: BrowseProductsQueryDto = { page: 1, limit: 100 };
    await controller.browseAll(query, hq);
    expect(service.browse).toHaveBeenCalledWith(query, false, undefined);
    await controller.browseAll({ ...query, depotId: OWN }, hq);
    expect(service.browse).toHaveBeenLastCalledWith(expect.anything(), false, [OWN]);
  });

  // Owner, 2026-12-29: a franchise owner runs the products of their own depot. The network's catalogue is
  // every depot's, so they neither see it here as theirs nor write it.
  describe('a franchise owner', () => {
    it('sees the products of their own depots, and is refused another depot', async () => {
      await controller.browseAll({ page: 1, limit: 100 }, owner);
      expect(service.browse).toHaveBeenLastCalledWith(expect.anything(), false, [OWN]);
      expect(() => controller.browseAll({ page: 1, limit: 100, depotId: OTHER }, owner)).toThrow(ForbiddenException);
    });

    it('adds a product to their own depot only', async () => {
      const dto: CreateProductDto = { name: 'Es batu', sku: 'ES', unit: 'Kantong', basePrice: 5000 };
      await controller.create({ ...dto, depotId: OWN }, owner);
      expect(service.create).toHaveBeenCalledWith(expect.objectContaining({ depotId: OWN }));
      service.create.mockClear();
      expect(() => controller.create({ ...dto, depotId: OTHER }, owner)).toThrow(ForbiddenException);
      expect(() => controller.create(dto, owner)).toThrow(ForbiddenException);
      expect(service.create).not.toHaveBeenCalled();
    });

    it.each([
      ['theirs', OWN, true],
      ['another depot’s', OTHER, false],
      ['the network’s', null, false],
    ])('changes, reads the prices of and retires a product that is %s: %s', async (_name, depotId, allowed) => {
      service.get.mockResolvedValue({ id: 'p1', depotId });
      const writes = [
        () => controller.update('p1', { name: 'x' }, owner),
        () => controller.priceHistory('p1', owner),
        () => controller.remove('p1', owner),
      ];
      for (const write of writes) {
        if (allowed) await write();
        else await expect(write()).rejects.toThrow(ForbiddenException);
      }
      const times = allowed ? 1 : 0;
      expect(service.update).toHaveBeenCalledTimes(times);
      expect(service.priceHistory).toHaveBeenCalledTimes(times);
      expect(service.deactivate).toHaveBeenCalledTimes(times);
    });
  });

  // Audit S-7: comma-separated ids, blanks dropped. A caller that sends nothing at all
  // gets an empty list rather than a 500.
  it('batch splits the id list and asks once', async () => {
    const [a, b, c] = [1, 2, 3].map((n) => `6f1c0812-3456-4789-8abc-00000000000${n}`);
    await controller.batch(`${a}, ${b} ,,${c}`);
    expect(service.byIds).toHaveBeenCalledWith([a, b, c]);
    await controller.batch(undefined);
    expect(service.byIds).toHaveBeenLastCalledWith([]);
    // `?ids=a&ids=b` arrives as an array.
    await controller.batch([a!, b!]);
    expect(service.byIds).toHaveBeenLastCalledWith([a, b]);
  });

  // F-008: a public address, so the ids are whatever a stranger typed. They reached the UUID
  // column, and each one was a 500 and an alert.
  it('leaves out what is not an id, and refuses a list no screen would send', async () => {
    await controller.batch("abc,1' or '1'='1");
    expect(service.byIds).toHaveBeenLastCalledWith([]);
    const many = Array.from({ length: 201 }, () => '6f1c0812-3456-4789-8abc-000000000001');
    expect(() => controller.batch(many.join(','))).toThrow(BadRequestException);
  });

  it('get delegates id with activeOnly=true', async () => {
    await controller.get('p1');
    expect(service.get).toHaveBeenCalledWith('p1', true);
  });

  it('create maps a full dto', async () => {
    const dto: CreateProductDto = {
      categoryId: 'cat-1',
      name: 'Galon',
      sku: 'GAL-19',
      description: 'desc',
      unit: 'Galon',
      basePrice: 20000,
      imageUrl: 'http://x/img.png',
    };
    await controller.create(dto, hq);
    expect(service.create).toHaveBeenCalledWith({
      categoryId: 'cat-1',
      name: 'Galon',
      sku: 'GAL-19',
      description: 'desc',
      unit: 'Galon',
      volumeMl: null,
      isGallon: false,
      basePrice: 20000,
      imageUrl: 'http://x/img.png',
      images: [],
      depotId: null,
    });
  });

  it('create defaults optional fields to null when omitted', async () => {
    const dto: CreateProductDto = {
      name: 'Galon',
      sku: 'GAL-19',
      unit: 'Galon',
      basePrice: 20000,
    };
    await controller.create(dto, hq);
    expect(service.create).toHaveBeenCalledWith({
      categoryId: null,
      name: 'Galon',
      sku: 'GAL-19',
      description: null,
      unit: 'Galon',
      volumeMl: null,
      isGallon: false,
      basePrice: 20000,
      imageUrl: null,
      images: [],
      depotId: null,
    });
  });

  it('update delegates id, dto and the actor', async () => {
    const dto: UpdateProductDto = { name: 'New' };
    await controller.update('p1', dto, { sub: 'staff-1' } as never);
    // CA-2-53: the version travels beside the body; this call names none.
    // PRD-1: and so does who is making the change, for the price trail.
    expect(service.update).toHaveBeenCalledWith('p1', dto, undefined, 'staff-1');
  });

  it('price history delegates to the service', async () => {
    await expect(controller.priceHistory('p1', hq)).resolves.toEqual([]);
    expect(service.priceHistory).toHaveBeenCalledWith('p1');
  });

  it('remove delegates to deactivate', async () => {
    await controller.remove('p1', hq);
    expect(service.deactivate).toHaveBeenCalledWith('p1');
  });
});
