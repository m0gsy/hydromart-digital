import { BadRequestException, ConflictException, ForbiddenException, Logger, NotFoundException, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthenticatedUser, CAPABILITY_KEY, SELF_SCOPED_KEY } from '@hydromart/platform';

import { SopRepository, SopVersionWithDepots, SopVersionWrite, SopWithVersions } from '../../src/application/ports/sop.repository';
import { MAX_SOP_PDF_BYTES, SopService } from '../../src/application/services/sop.service';
import { audienceTargets, coversDepot, currentVersion, dayKeyOf, inForce, sopFileName } from '../../src/domain/sop';
import { SopPrismaRepository } from '../../src/infrastructure/prisma/sop.prisma.repository';
import { CreateSopDto, InForceQueryDto, SopVersionDto, UnreadSopDto } from '../../src/modules/dto/sop.dto';
import { SelfSopController, SopController } from '../../src/modules/sop.controller';

const D1 = '00000000-0000-4000-8000-000000000001';
const D2 = '00000000-0000-4000-8000-000000000002';
const D3 = '00000000-0000-4000-8000-000000000003';
const SOP1 = '00000000-0000-4000-8000-0000000000a1';
const SOP2 = '00000000-0000-4000-8000-0000000000a2';
const FILE_KEY = 'hr/sop/00000000-0000-4000-8000-0000000000f1.pdf';

const head: AuthenticatedUser = { sub: 'ho-1', role: 'HEAD_OFFICE' as never, phone: null, depotId: null };
const hr: AuthenticatedUser = { sub: 'hr-1', role: 'HR' as never, phone: null, depotId: null };
const kepala: AuthenticatedUser = { sub: 'kd-1', role: 'KEPALA_DEPOT' as never, phone: null, depotId: D1 };

// WIB 2026-11-28 03:00 is still 2026-11-27 in UTC: the day a UTC cut would get wrong.
const NOW = new Date('2026-11-27T20:00:00.000Z');
const TODAY = '2026-11-28';

describe('domain/sop', () => {
  const v = (versionNo: number, effectiveFrom: string, allDepots: boolean, depotIds: string[] = []) => ({
    versionNo,
    effectiveFrom,
    allDepots,
    depotIds,
  });

  it('reads a @db.Date as its own calendar day', () => {
    expect(dayKeyOf(new Date('2026-11-28T00:00:00.000Z'))).toBe('2026-11-28');
  });

  it('covers a depot when the version names it or names everyone', () => {
    expect(coversDepot(v(1, TODAY, true), D1)).toBe(true);
    expect(coversDepot(v(1, TODAY, false, [D1]), D1)).toBe(true);
    expect(coversDepot(v(1, TODAY, false, [D2]), D1)).toBe(false);
  });

  it('puts a version in force on its effective day, not before', () => {
    expect(inForce([v(1, TODAY, true)], D1, TODAY)?.versionNo).toBe(1);
    expect(inForce([v(1, '2026-11-29', true)], D1, TODAY)).toBeNull();
  });

  it('lets the highest number that has taken effect and covers the depot win', () => {
    const versions = [v(1, '2026-01-01', true), v(2, '2026-06-01', false, [D2]), v(3, '2027-01-01', true)];
    expect(inForce(versions, D1, TODAY)?.versionNo).toBe(1); // v2 names another depot
    expect(inForce(versions, D2, TODAY)?.versionNo).toBe(2);
    expect(inForce([...versions].reverse(), D2, TODAY)?.versionNo).toBe(2); // order does not matter
    expect(inForce([v(1, '2026-01-01', false, [D2])], D1, TODAY)).toBeNull();
  });

  it('names the newest version in effect anywhere', () => {
    expect(currentVersion([v(1, '2026-01-01', true), v(2, '2026-02-01', false, [D2]), v(3, '2027-01-01', true)], TODAY)?.versionNo).toBe(2);
    expect(currentVersion([v(1, '2027-01-01', true)], TODAY)).toBeNull();
    expect(currentVersion([v(2, '2026-02-01', true), v(1, '2026-01-01', true)], TODAY)?.versionNo).toBe(2);
  });

  it('turns a version into audience targets', () => {
    expect(audienceTargets({ allDepots: true, depotIds: [] })).toEqual([{ dimension: 'COMPANY', value: null }]);
    expect(audienceTargets({ allDepots: false, depotIds: [D1, D2] })).toEqual([
      { dimension: 'DEPOT', value: D1 },
      { dimension: 'DEPOT', value: D2 },
    ]);
  });
});

// ── service ───────────────────────────────────────────────────────────

const staff = (id: string, depotId: string | null, over: Record<string, unknown> = {}) => ({
  id,
  employeeCode: `HR-${id}`,
  fullName: `Nama ${id}`,
  position: 'Staff',
  depotId,
  homeDepotId: null,
  departmentId: null,
  status: 'ACTIVE',
  phone: `08-${id}`,
  authSubjectId: `auth-${id}`,
  ...over,
});

class FakeRepo implements SopRepository {
  sops: SopWithVersions[] = [];
  acks = new Map<string, string[]>();
  failAdd: unknown[] = [];
  addReturnsNull = false;
  private seq = 0;

  private build(versionNo: number, w: SopVersionWrite, sopId: string): SopVersionWithDepots {
    const { depotIds, ...rest } = w;
    return {
      id: `ver-${++this.seq}`,
      sopId,
      versionNo,
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
      ...rest,
      depots: depotIds.map((depotId) => ({ depotId })),
    } as unknown as SopVersionWithDepots;
  }

  async create(title: string, createdBy: string | null, w: SopVersionWrite): Promise<SopWithVersions> {
    const sop = { id: `sop-${++this.seq}`, title, createdBy, createdAt: new Date('2026-11-01T00:00:00.000Z'), versions: [] } as unknown as SopWithVersions;
    sop.versions.push(this.build(1, w, sop.id));
    this.sops.push(sop);
    return sop;
  }
  async addVersion(sopId: string, w: SopVersionWrite): Promise<SopVersionWithDepots | null> {
    const failure = this.failAdd.shift();
    if (failure) throw failure;
    const sop = this.sops.find((s) => s.id === sopId);
    if (!sop || this.addReturnsNull) return null;
    const row = this.build(sop.versions.length + 1, w, sopId);
    sop.versions.unshift(row);
    return row;
  }
  async findById(id: string) {
    return this.sops.find((s) => s.id === id) ?? null;
  }
  async list() {
    return this.sops;
  }
  async findVersion(versionId: string) {
    for (const sop of this.sops) {
      const version = sop.versions.find((x) => x.id === versionId);
      if (version) return { ...version, sop } as never;
    }
    return null;
  }
  async listVersions(sopIds: readonly string[]) {
    return this.sops.filter((s) => sopIds.includes(s.id)).flatMap((s) => s.versions.map((x) => ({ ...x, sop: s }))) as never;
  }
  async countAcks(versionIds: readonly string[]) {
    return new Map(versionIds.filter((id) => this.acks.has(id)).map((id) => [id, this.acks.get(id)!.length]));
  }
  async listAckedEmployeeIds(versionId: string) {
    return this.acks.get(versionId) ?? [];
  }
  ackTimes = new Map<string, Date>();
  async ack(versionId: string, employeeId: string) {
    const key = `${versionId}:${employeeId}`;
    if (!this.ackTimes.has(key)) {
      this.ackTimes.set(key, new Date(`2026-11-28T0${this.ackTimes.size}:00:00.000Z`));
      this.acks.set(versionId, [...(this.acks.get(versionId) ?? []), employeeId]);
    }
    return { ackedAt: this.ackTimes.get(key)! };
  }
  async ackedAt(employeeId: string, versionIds: readonly string[]) {
    return new Map(versionIds.filter((v) => this.ackTimes.has(`${v}:${employeeId}`)).map((v) => [v, this.ackTimes.get(`${v}:${employeeId}`)!]));
  }
}

/** Let queued promise work run (fake timers hold back setImmediate). */
const settle = async () => {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
};

const PDF = Buffer.from('%PDF-1.4\n%fake\n');

describe('SopService', () => {
  let repo: FakeRepo;
  let employees: { list: jest.Mock; findByAuthSubjectId: jest.Mock };
  let storage: { put: jest.Mock; getObject: jest.Mock; remove: jest.Mock };
  let scan: { assertClean: jest.Mock };
  let service: SopService;
  let warn: jest.SpyInstance;
  let roster: ReturnType<typeof staff>[];

  const input = (over: Record<string, unknown> = {}) => ({
    body: 'Cuci tangan sebelum mengisi galon.',
    effectiveFrom: TODAY,
    allDepots: true,
    ...over,
  });

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    repo = new FakeRepo();
    roster = [staff('e1', D1), staff('e2', D1), staff('e3', D2), staff('e4', null), staff('e5', D3, { homeDepotId: D1 })];
    employees = {
      list: jest.fn(async () => ({ rows: roster, total: roster.length })),
      findByAuthSubjectId: jest.fn(async (sub: string) => roster.find((e) => e.authSubjectId === sub) ?? null),
    };
    scan = { assertClean: jest.fn(async () => undefined) };
    storage = {
      put: jest.fn(async () => ({ url: 'https://files/x', key: FILE_KEY })),
      getObject: jest.fn(),
      remove: jest.fn(),
    };
    service = new SopService(repo, employees as never, storage as never, { isActive: jest.fn(async () => true) } as never, scan);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('upload', () => {
    it('refuses a missing file, a non-PDF whatever it is called, and an oversized one', async () => {
      await expect(service.upload(head, undefined)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.upload(head, { buffer: Buffer.from('<html>pdf</html>'), size: 20 })).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.upload(head, { buffer: PDF, size: MAX_SOP_PDF_BYTES + 1 })).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(storage.put).not.toHaveBeenCalled();
    });

    it('stores a PDF under hr/sop and returns its key', async () => {
      await expect(service.upload(head, { buffer: PDF, size: 15, originalname: 'sop-galon.pdf' })).resolves.toEqual({
        fileKey: FILE_KEY,
        fileName: 'sop-galon.pdf',
        sizeBytes: 15,
      });
      expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({ keyPrefix: 'hr/sop', ext: 'pdf', contentType: 'application/pdf' }));
      expect((await service.upload(head, { buffer: PDF, size: 15 })).fileName).toBe('sop.pdf');
    });

    it('F-027: scans the PDF first, and stores nothing the scanner refuses', async () => {
      await service.upload(head, { buffer: PDF, size: 15 });
      expect(scan.assertClean).toHaveBeenLastCalledWith(PDF, head.sub);
      storage.put.mockClear();
      scan.assertClean.mockRejectedValueOnce(new BadRequestException('File ditolak'));
      await expect(service.upload(head, { buffer: PDF, size: 15 })).rejects.toThrow('File ditolak');
      expect(storage.put).not.toHaveBeenCalled();
    });

    it.each([
      ['SOP Cuci Galon (v2).pdf', 'SOP Cuci Galon (v2).pdf'],
      ['SOP.hta', 'SOP.hta.pdf'],
      ['../../../data/x.pdf', '_.._.._data_x.pdf'],
      ['C:\\temp\\a.bat', 'C__temp_a.bat.pdf'],
      ['laporan\u202Efdp.exe', 'laporan_fdp.exe.pdf'],
      ['.pdf', 'sop.pdf'],
      ['', 'sop.pdf'],
      [undefined, 'sop.pdf'],
      ['a'.repeat(300), `${'a'.repeat(190)}.pdf`],
    ])('F-027: staff save %j as %j, whatever the publisher typed', async (typed, saved) => {
      expect(sopFileName(typed)).toBe(saved);
      expect((await service.upload(head, { buffer: PDF, size: 15, originalname: typed })).fileName).toBe(saved);
    });

    it('answers 503 when storage is down or not configured', async () => {
      storage.put.mockRejectedValueOnce(new Error('s3 down'));
      await expect(service.upload(head, { buffer: PDF, size: 15 })).rejects.toBeInstanceOf(ServiceUnavailableException);
      storage.put.mockResolvedValueOnce({ url: '', key: '' });
      await expect(service.upload(head, { buffer: PDF, size: 15 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  describe('create and addVersion', () => {
    it('creates a SOP with version 1 and freezes the audience', async () => {
      const out = await service.create(head, 'SOP isi ulang galon', input());
      expect(out.title).toBe('SOP isi ulang galon');
      expect(out.versions).toHaveLength(1);
      expect(out.versions[0]).toMatchObject({
        versionNo: 1,
        title: 'SOP isi ulang galon',
        effectiveFrom: TODAY,
        allDepots: true,
        audienceSize: 5,
        ackCount: 0,
        unread: 5,
        hasFile: false,
        fileName: null,
        sizeBytes: null,
        body: 'Cuci tangan sebelum mengisi galon.',
      });
      expect(repo.sops[0].createdBy).toBe('ho-1');
    });

    it('counts a depot audience once per person, lent staff included', async () => {
      const out = await service.create(head, 'SOP depot', input({ allDepots: false, depotIds: [D1, D1, D2], versionTitle: ' Versi depot ' }));
      // e1, e2 at D1, e3 at D2, e5 lent to D3 but belongs to D1; e4 sits above depots.
      expect(out.versions[0]).toMatchObject({ audienceSize: 4, depotIds: [D1, D2], title: 'Versi depot' });
    });

    it('keeps a PDF the upload route minted, with a default name', async () => {
      const withFile = await service.create(head, 'SOP pdf', input({ body: '   ', fileKey: FILE_KEY, sizeBytes: 15 }));
      expect(withFile.versions[0]).toMatchObject({ hasFile: true, fileName: 'sop.pdf', sizeBytes: 15, body: null });
      const named = await service.create(head, 'SOP pdf 2', input({ fileKey: FILE_KEY, fileName: 'a.pdf' }));
      expect(named.versions[0]).toMatchObject({ fileName: 'a.pdf', sizeBytes: null });
    });

    it.each([
      ['both everyone and a list', { allDepots: true, depotIds: [D1] }],
      ['neither', { allDepots: false }],
      ['an empty list', { allDepots: false, depotIds: [] }],
      ['a date that is not real', { effectiveFrom: '2026-02-31' }],
      ['a date that cannot parse', { effectiveFrom: '2026-13-45' }],
      ['yesterday (WIB), which is today in UTC', { effectiveFrom: '2026-11-27' }],
      ['no text and no file', { body: '  ' }],
      ['a file key from another folder', { fileKey: 'hr/documents/00000000-0000-4000-8000-0000000000f1.pdf' }],
      ['a file key made of 36 dashes', { fileKey: `hr/sop/${'-'.repeat(36)}.pdf` }],
      ['a file key that is not a pdf', { fileKey: 'hr/sop/00000000-0000-4000-8000-0000000000f1.png' }],
    ])('refuses %s', async (_name, over) => {
      await expect(service.create(head, 'SOP', input(over))).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.sops).toHaveLength(0);
    });

    it('accepts today and a future day, and stops reading a roster that never ends', async () => {
      await expect(service.create(head, 'SOP', input({ effectiveFrom: '2027-01-01' }))).resolves.toBeDefined();
      employees.list.mockResolvedValue({ rows: roster, total: 9999 });
      await service.create(head, 'SOP', input());
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('roster not fully read'));
      expect(employees.list).toHaveBeenCalledTimes(101);
    });

    it('reads the whole roster page by page, so a large audience is counted in full', async () => {
      const big = Array.from({ length: 2500 }, (_, i) => staff(`b${i}`, D1));
      employees.list.mockImplementation(async ({ skip, take }: { skip: number; take: number }) => ({ rows: big.slice(skip, skip + take), total: big.length }));
      const out = await service.create(head, 'SOP besar', input());
      expect(out.versions[0].audienceSize).toBe(2500);
      expect(employees.list).toHaveBeenCalledTimes(3);
      employees.list.mockResolvedValue({ rows: [], total: 5 });
      expect((await service.create(head, 'SOP kosong', input())).versions[0].audienceSize).toBe(0);
    });

    it('checks depots ten at a time, never all at once', async () => {
      let inFlight = 0;
      let peak = 0;
      const isActive = jest.fn(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return true;
      });
      const checked = new SopService(repo, employees as never, storage as never, { isActive } as never, scan);
      const ids = Array.from({ length: 25 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      await checked.create(head, 'SOP', input({ allDepots: false, depotIds: ids }));
      expect(isActive).toHaveBeenCalledTimes(25);
      expect(peak).toBe(10);
    });

    it('refuses a depot id that depot-service does not know, and passes a 503 on', async () => {
      const isActive = jest.fn(async (id: string) => {
        if (id === D2) throw new NotFoundException('x');
        if (id === D3) throw new ServiceUnavailableException('down');
        return true;
      });
      const checked = new SopService(repo, employees as never, storage as never, { isActive } as never, scan);
      await expect(checked.create(head, 'SOP', input({ allDepots: false, depotIds: [D1, D2] }))).rejects.toBeInstanceOf(BadRequestException);
      await expect(checked.create(head, 'SOP', input({ allDepots: false, depotIds: [D1, D3] }))).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(checked.create(head, 'SOP', input({ allDepots: false, depotIds: [D1] }))).resolves.toBeDefined();
      await expect(checked.create(head, 'SOP', input())).resolves.toBeDefined(); // everyone: nothing to look up
      expect(repo.sops).toHaveLength(2);
    });

    it('adds version n+1 and leaves the old one untouched', async () => {
      const first = await service.create(head, 'SOP isi ulang', input());
      const out = await service.addVersion(head, first.id, input({ body: 'Revisi', versionTitle: 'Revisi November' }));
      expect(out.versions.map((x) => x.versionNo)).toEqual([2, 1]);
      expect(out.versions[0]).toMatchObject({ title: 'Revisi November', body: 'Revisi' });
      expect(out.versions[1].body).toBe('Cuci tangan sebelum mengisi galon.');
      const plain = await service.addVersion(head, first.id, input({ body: 'Revisi 2' }));
      expect(plain.versions[0].title).toBe('SOP isi ulang');
    });

    it('404s an unknown SOP, whether the lookup or the write finds it missing', async () => {
      await expect(service.addVersion(head, SOP1, input())).rejects.toBeInstanceOf(NotFoundException);
      const sop = await service.create(head, 'SOP', input());
      repo.addReturnsNull = true;
      await expect(service.addVersion(head, sop.id, input())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('retries once when two writers race for the same number, then gives up with 409', async () => {
      const sop = await service.create(head, 'SOP', input());
      const clash = { code: 'P2002' };
      repo.failAdd = [clash];
      await expect(service.addVersion(head, sop.id, input())).resolves.toBeDefined();
      repo.failAdd = [clash, clash];
      await expect(service.addVersion(head, sop.id, input())).rejects.toBeInstanceOf(ConflictException);
      repo.failAdd = [new Error('db down')];
      await expect(service.addVersion(head, sop.id, input())).rejects.toThrow('db down');
    });
  });

  describe('reading', () => {
    it('lists each SOP with its current and upcoming version and the ack counts', async () => {
      const a = await service.create(head, 'SOP A', input({ effectiveFrom: TODAY }));
      repo.acks.set(a.versions[0].id, ['e1', 'e2']);
      await service.addVersion(head, a.id, input({ effectiveFrom: '2027-02-01' }));
      await service.addVersion(head, a.id, input({ effectiveFrom: '2027-03-01' })); // two upcoming: the newest number is shown
      await service.create(head, 'SOP B', input({ effectiveFrom: '2027-03-01' }));
      // A third SOP whose only version is old: no upcoming.
      repo.sops.push({ ...repo.sops[0], id: 'sop-old', versions: [{ ...repo.sops[0].versions[0], id: 'ver-old', effectiveFrom: new Date('2026-01-01T00:00:00.000Z') }] } as never);
      const list = await service.list(head);
      expect(list).toHaveLength(3);
      expect(list[0]).toMatchObject({ title: 'SOP A', versionCount: 3 });
      expect(list[0].current).toMatchObject({ versionNo: 1, ackCount: 2, unread: 3, audienceSize: 5 });
      expect(list[0].upcoming).toMatchObject({ versionNo: 3, effectiveFrom: '2027-03-01', ackCount: 0 });
      expect(list[1]).toMatchObject({ current: null, upcoming: { versionNo: 1 } });
      expect(list[2]).toMatchObject({ current: { id: 'ver-old', ackCount: 0 }, upcoming: null });
    });

    it('never shows a negative unread count when more acked than the frozen audience', async () => {
      const a = await service.create(head, 'SOP A', input());
      repo.acks.set(a.versions[0].id, ['e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
      expect((await service.list(head))[0].current?.unread).toBe(0);
    });

    it('returns one SOP with its history, or 404', async () => {
      const a = await service.create(head, 'SOP A', input());
      expect((await service.getById(head, a.id)).versions).toHaveLength(1);
      await expect(service.getById(head, SOP2)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // Owner, 2026-12-29: a franchise owner sees which SOPs bind their depot and who has not read them.
  describe('a franchise owner', () => {
    const owner = (...depotIds: string[]): AuthenticatedUser =>
      ({ sub: 'fo-1', role: 'FRANCHISE_OWNER' as never, phone: null, depotId: null, depotIds }) as never;

    it('lists the SOPs that reach their depots, counted over their own people', async () => {
      const a = await service.create(head, 'SOP A', input({ effectiveFrom: TODAY }));
      await service.create(head, 'SOP depot lain', input({ allDepots: false, depotIds: [D2, D3] }));
      const mixed = await service.create(head, 'SOP dua depot', input({ allDepots: false, depotIds: [D1, D2] }));
      repo.acks.set(a.versions[0].id, ['e1', 'e3', 'gone']); // e3 is another depot, gone has left
      const list = await service.list(owner(D1));
      expect(list.map((s) => s.title)).toEqual(['SOP A', 'SOP dua depot']);
      expect(list[0].current).toMatchObject({ audienceSize: 2, ackCount: 1, unread: 1 });
      // Names their own depot only, not the partner next door.
      expect((await service.getById(owner(D1), mixed.id)).versions[0].depotIds).toEqual([D1]);
    });

    it('opens one SOP with only the versions that reach them, and 404s one that never does', async () => {
      const a = await service.create(head, 'SOP A', input());
      await service.addVersion(head, a.id, input({ allDepots: false, depotIds: [D2] }));
      const seen = await service.getById(owner(D1), a.id);
      expect(seen.versions.map((v) => v.versionNo)).toEqual([1]);
      expect(seen.versions[0]).toMatchObject({ audienceSize: 2, unread: 2 });
      const other = await service.create(head, 'SOP depot lain', input({ allDepots: false, depotIds: [D2] }));
      await expect(service.getById(owner(D1), other.id)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('names who has not read a version at their own depots, and refuses another depot', async () => {
      const a = await service.create(head, 'SOP A', input());
      const page = await service.unread(owner(D1), a.versions[0].id, {});
      expect(page.items.map((i) => i.employeeId)).toEqual(['e1', 'e2']);
      expect(page).toMatchObject({ audienceSize: 2, unreadTotal: 2 });
      await expect(service.unread(owner(D1), a.versions[0].id, { depotId: D2 })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('opens the PDF of a version that reaches them, not one written for another depot', async () => {
      storage.getObject.mockResolvedValue({ body: PDF });
      const mine = await service.create(head, 'SOP A', input({ fileKey: FILE_KEY, fileName: 'a.pdf' }));
      const other = await service.create(head, 'SOP B', input({ allDepots: false, depotIds: [D2], fileKey: FILE_KEY, fileName: 'b.pdf' }));
      expect((await service.fileForSelf(owner(D1), mine.versions[0].id)).fileName).toBe('a.pdf');
      await expect(service.fileForSelf(owner(D1), other.versions[0].id)).rejects.toBeInstanceOf(NotFoundException);
      // Head office still opens any.
      expect((await service.fileForSelf(head, other.versions[0].id)).fileName).toBe('b.pdf');
    });

    it('is refused while they own no depot', async () => {
      await service.create(head, 'SOP A', input());
      await expect(service.list(owner())).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('unread', () => {
    it('is the audience minus the acks, counted per depot', async () => {
      const a = await service.create(head, 'SOP A', input());
      const versionId = a.versions[0].id;
      repo.acks.set(versionId, ['e1']);
      const page = await service.unread(hr, versionId, {});
      expect(page).toMatchObject({ versionId, versionNo: 1, audienceSize: 5, ackCount: 1, unreadTotal: 4, page: 1, pageSize: 50 });
      expect(page.items.map((i) => i.employeeId)).toEqual(['e2', 'e3', 'e4', 'e5']);
      expect(page.items[0]).toEqual({ employeeId: 'e2', employeeCode: 'HR-e2', fullName: 'Nama e2', position: 'Staff', depotId: D1 });
      expect(page.byDepot).toEqual(expect.arrayContaining([{ depotId: D1, unread: 1 }, { depotId: D2, unread: 1 }, { depotId: null, unread: 1 }, { depotId: D3, unread: 1 }]));
    });

    it('narrows to one depot when asked, and pages', async () => {
      const a = await service.create(head, 'SOP A', input());
      const versionId = a.versions[0].id;
      const one = await service.unread(hr, versionId, { depotId: D1 });
      expect(one.items.map((i) => i.employeeId)).toEqual(['e1', 'e2']);
      const paged = await service.unread(hr, versionId, { page: 2, pageSize: 2 });
      expect(paged).toMatchObject({ page: 2, pageSize: 2, unreadTotal: 5 });
      expect(paged.items.map((i) => i.employeeId)).toEqual(['e3', 'e4']);
    });

    it('keeps a depot-bound reader to their own depot, and drops people above depots', async () => {
      const a = await service.create(head, 'SOP A', input());
      const page = await service.unread(kepala, a.versions[0].id, {});
      expect(page.items.map((i) => i.employeeId)).toEqual(['e1', 'e2']);
    });

    it('only chases people the version actually reaches', async () => {
      const a = await service.create(head, 'SOP depot', input({ allDepots: false, depotIds: [D2] }));
      const page = await service.unread(hr, a.versions[0].id, {});
      expect(page.items.map((i) => i.employeeId)).toEqual(['e3']);
    });

    it('404s an unknown version', async () => {
      await expect(service.unread(hr, SOP1, {})).rejects.toBeInstanceOf(NotFoundException);
    });

    it('counts only acks of audience members the caller may see, so the numbers reconcile', async () => {
      const a = await service.create(head, 'SOP A', input());
      repo.acks.set(a.versions[0].id, ['e1', 'e3', 'gone']); // e3 is another depot, gone has left
      const page = await service.unread(kepala, a.versions[0].id, {});
      expect(page).toMatchObject({ ackCount: 1, unreadTotal: 1 });
      const all = await service.unread(hr, a.versions[0].id, {});
      expect(all).toMatchObject({ ackCount: 2, unreadTotal: 3 });
    });
  });

  describe('the employee side', () => {
    const asStaff = (id: string, role = 'STAFF_DEPOT'): AuthenticatedUser => ({ sub: `auth-${id}`, role: role as never, phone: null, depotId: null });
    let all: Awaited<ReturnType<SopService['create']>>;
    let onlyD3: Awaited<ReturnType<SopService['create']>>;

    beforeEach(async () => {
      all = await service.create(head, 'SOP umum', input());
      onlyD3 = await service.create(head, 'SOP depot tiga', input({ allDepots: false, depotIds: [D3] }));
      await service.create(head, 'SOP depot dua', input({ allDepots: false, depotIds: [D2] }));
      await service.create(head, 'SOP nanti', input({ effectiveFrom: '2027-01-01' }));
    });

    it('lists what binds me: my depot and the one I am lent from, once each; above depots only the company-wide', async () => {
      expect((await service.mine(asStaff('e1'))).map((i) => i.sopTitle)).toEqual(['SOP umum']);
      const lent = await service.mine(asStaff('e5'));
      expect(lent.map((i) => i.sopTitle).sort()).toEqual(['SOP depot tiga', 'SOP umum']);
      expect((await service.mine(asStaff('e4'))).map((i) => i.sopTitle)).toEqual(['SOP umum']);
      await expect(service.mine(asStaff('nobody'))).rejects.toBeInstanceOf(NotFoundException);
    });

    it('marks a version read once I acknowledged it, with the time', async () => {
      await service.ack(asStaff('e1'), all.versions[0].id);
      const [item] = await service.mine(asStaff('e1'));
      expect(item).toMatchObject({ versionNo: 1, acked: true, hasFile: false, effectiveFrom: TODAY });
      expect(item.ackedAt).toBeInstanceOf(Date);
      expect((await service.mine(asStaff('e2')))[0]).toMatchObject({ acked: false, ackedAt: null });
    });

    it('acknowledges once however often it is asked, and refuses what does not reach me', async () => {
      const id = all.versions[0].id;
      const first = await service.ack(asStaff('e1'), id);
      expect(await service.ack(asStaff('e1'), id)).toEqual(first);
      expect(repo.acks.get(id)).toEqual(['e1']);
      await expect(service.ack(asStaff('e1'), onlyD3.versions[0].id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.ack(asStaff('e1'), SOP1)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.ack(asStaff('nobody'), id)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a leaver whose token is still alive', async () => {
      roster.push(staff('gone', D1, { status: 'RESIGNED' }));
      const leaver = asStaff('gone');
      await expect(service.mine(leaver)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.ack(leaver, all.versions[0].id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.versionForSelf(leaver, all.versions[0].id)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('lists one version per SOP for lent staff: where they work now wins over home', async () => {
      const sop = await service.create(head, 'SOP dua wajah', input({ allDepots: false, depotIds: [D3] }));
      await service.addVersion(head, sop.id, input({ body: 'khusus rumah', allDepots: false, depotIds: [D1] }));
      const items = (await service.mine(asStaff('e5'))).filter((i) => i.sopTitle === 'SOP dua wajah');
      expect(items).toHaveLength(1);
      expect(items[0].versionNo).toBe(1); // D3 (current depot), not the D1 version
    });

    it('lets me read a version ahead of its day but not acknowledge it until it takes effect', async () => {
      const future = await service.create(head, 'SOP besok', input({ effectiveFrom: '2026-11-29' }));
      const id = future.versions[0].id;
      await expect(service.versionForSelf(asStaff('e1'), id)).resolves.toMatchObject({ body: expect.any(String) });
      await expect(service.ack(asStaff('e1'), id)).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.acks.get(id)).toBeUndefined();
      jest.setSystemTime(new Date('2026-11-28T17:30:00.000Z')); // 00:30 WIB on the 29th
      await expect(service.ack(asStaff('e1'), id)).resolves.toBeDefined();
    });

    it('answers 404 when the stored PDF is gone, and passes other storage errors on', async () => {
      const withFile = await service.create(head, 'SOP pdf hilang', input({ fileKey: FILE_KEY }));
      const id = withFile.versions[0].id;
      storage.getObject.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NoSuchKey' }));
      await expect(service.fileForSelf(asStaff('e1'), id)).rejects.toBeInstanceOf(NotFoundException);
      storage.getObject.mockRejectedValueOnce({ Code: 'NoSuchKey' });
      await expect(service.fileForSelf(asStaff('e1'), id)).rejects.toBeInstanceOf(NotFoundException);
      storage.getObject.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
      await expect(service.fileForSelf(asStaff('e1'), id)).rejects.toBeInstanceOf(NotFoundException);
      storage.getObject.mockRejectedValueOnce(new Error('s3 down'));
      await expect(service.fileForSelf(asStaff('e1'), id)).rejects.toThrow('s3 down');
    });

    it('shows one version with its text, only to someone it reaches', async () => {
      const detail = await service.versionForSelf(asStaff('e1'), all.versions[0].id);
      expect(detail).toMatchObject({ sopTitle: 'SOP umum', body: 'Cuci tangan sebelum mengisi galon.', acked: false });
      await expect(service.versionForSelf(asStaff('e1'), onlyD3.versions[0].id)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('streams the PDF to its audience, and to head office and HR without an employee row', async () => {
      const withFile = await service.create(head, 'SOP pdf', input({ body: undefined, fileKey: FILE_KEY, fileName: 'a b.pdf' }));
      const noName = await service.create(head, 'SOP pdf 2', input({ fileKey: FILE_KEY }));
      repo.sops.find((s) => s.id === noName.id)!.versions[0].fileName = null;
      storage.getObject.mockResolvedValue({ body: PDF, contentType: 'application/pdf' });
      const id = withFile.versions[0].id;
      await expect(service.fileForSelf(asStaff('e1'), id)).resolves.toEqual({ body: PDF, fileName: 'a b.pdf' });
      expect(storage.getObject).toHaveBeenCalledWith(FILE_KEY);
      await expect(service.fileForSelf(head, id)).resolves.toMatchObject({ fileName: 'a b.pdf' });
      await expect(service.fileForSelf(hr, noName.versions[0].id)).resolves.toMatchObject({ fileName: 'sop.pdf' });
      // text only, unknown, or outside the audience
      await expect(service.fileForSelf(asStaff('e1'), all.versions[0].id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.fileForSelf(head, SOP1)).rejects.toBeInstanceOf(NotFoundException);
      const d3pdf = await service.create(head, 'SOP pdf d3', input({ allDepots: false, depotIds: [D3], fileKey: FILE_KEY }));
      await expect(service.fileForSelf(asStaff('e1'), d3pdf.versions[0].id)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('the publish notice', () => {
    it('tells each person with a login once, through the announcement event, and survives a failure', async () => {
      const notify = jest.fn(async (_e: string, phone: string, _vars?: Record<string, string>, _sub?: string | null) => {
        if (phone === '08-e2') throw new Error('crm down');
      });
      roster.push(staff('e6', D1, { authSubjectId: null }));
      const noticing = new SopService(repo, employees as never, storage as never, { isActive: jest.fn(async () => true) } as never, scan, { notify });
      const out = await noticing.create(head, 'SOP baru', input({ allDepots: false, depotIds: [D1], effectiveFrom: '2026-12-01' }));
      await settle();
      // e1, e2, e5 (lent from D1) have logins; e6 has none.
      expect(notify.mock.calls.map((c) => c[1])).toEqual(['08-e1', '08-e2', '08-e5']);
      expect(notify).toHaveBeenCalledWith(
        'HR_ANNOUNCEMENT',
        '08-e1',
        // The date in words, not 2026-12-01: a person reads this on their phone.
        expect.objectContaining({ title: 'SOP baru: SOP baru (versi 1)', level: 'INFO', body: expect.stringContaining('1 Desember 2026') }),
        'auth-e1',
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('crm down'));
      notify.mockClear();
      await noticing.addVersion(head, out.id, input({ allDepots: false, depotIds: [D2], effectiveFrom: '2026-12-02' }));
      await settle();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][2]).toMatchObject({ title: 'SOP baru: SOP baru (versi 2)' });
    });
  });

  describe('the publish notice does not hold the response', () => {
    it('answers before the notices are out, sends ten at a time, and a failing notice never fails the publish', async () => {
      roster.splice(0, roster.length, ...Array.from({ length: 25 }, (_, i) => staff('n' + i, D1)));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let inFlight = 0;
      let peak = 0;
      const notify = jest.fn(async (_e: string, phone: string, _v?: Record<string, string>, _s?: string | null) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await gate;
        inFlight -= 1;
        if (phone === '08-n3') throw new Error('crm down');
      });
      const noticing = new SopService(repo, employees as never, storage as never, { isActive: jest.fn(async () => true) } as never, scan, { notify });
      const out = await noticing.create(head, 'SOP besar', input());
      expect(out.versions[0].audienceSize).toBe(25);
      await settle();
      expect(notify).toHaveBeenCalledTimes(10); // the response is out while the first chunk is still pending
      release();
      await settle();
      expect(notify).toHaveBeenCalledTimes(25);
      expect(peak).toBe(10);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('crm down'));
    });
  });

  describe('inForceFor', () => {
    it('answers the version in force for a depot, per SOP, by the WIB day', async () => {
      const all = await service.create(head, 'SOP umum', input({ effectiveFrom: TODAY }));
      const onlyD2 = await service.create(head, 'SOP khusus', input({ allDepots: false, depotIds: [D2] }));
      await service.addVersion(head, all.id, input({ body: 'v2', effectiveFrom: '2026-11-29' }));
      const out = await service.inForceFor(D1, [all.id, onlyD2.id, SOP2]);
      expect(out.items).toEqual([{ sopId: all.id, versionId: all.versions[0].id, versionNo: 1, title: 'SOP umum', effectiveFrom: TODAY }]);
      // An hour earlier it is still the 27th in WIB: nothing in force yet.
      expect((await service.inForceFor(D1, [all.id], new Date('2026-11-27T16:59:00.000Z'))).items).toEqual([]);
      // Two days on, version 2 binds the depot.
      expect((await service.inForceFor(D1, [all.id], new Date('2026-11-29T05:00:00.000Z'))).items[0].versionNo).toBe(2);
    });
  });
});

// ── controller ────────────────────────────────────────────────────────

describe('SopController', () => {
  it('delegates every route to the service', () => {
    const svc = {
      upload: jest.fn(),
      create: jest.fn(),
      addVersion: jest.fn(),
      list: jest.fn(),
      inForceFor: jest.fn(),
      unread: jest.fn(),
      getById: jest.fn(),
    };
    const c = new SopController(svc as never);
    const file = { buffer: PDF, size: 15 };
    c.upload(head, file);
    expect(svc.upload).toHaveBeenCalledWith(head, file);
    const dto = { title: 'SOP', effectiveFrom: TODAY, allDepots: true } as never;
    c.create(dto, head);
    expect(svc.create).toHaveBeenCalledWith(head, 'SOP', dto);
    c.addVersion(SOP1, dto, head);
    expect(svc.addVersion).toHaveBeenCalledWith(head, SOP1, dto);
    c.list(head);
    expect(svc.list).toHaveBeenCalledWith(head);
    c.inForce({ depotId: D1, ids: [SOP1] });
    expect(svc.inForceFor).toHaveBeenCalledWith(D1, [SOP1]);
    const q = { depotId: D1, page: 2 };
    c.unread(SOP1, q, hr);
    expect(svc.unread).toHaveBeenCalledWith(hr, SOP1, q);
    c.getById(SOP1, hr);
    expect(svc.getById).toHaveBeenCalledWith(hr, SOP1);
  });

  it('guards the writes with sopManage, the reads with sopRead, and the lookup with the internal key', () => {
    const cap = (name: keyof SopController) =>
      (Reflect.getMetadata(CAPABILITY_KEY, SopController.prototype[name] as never) as string | undefined) ?? null;
    expect(cap('upload')).toBe('sopManage');
    expect(cap('create')).toBe('sopManage');
    expect(cap('addVersion')).toBe('sopManage');
    expect(cap('list')).toBe('sopRead');
    expect(cap('unread')).toBe('sopRead');
    expect(cap('getById')).toBe('sopRead');
    expect(cap('inForce')).toBeNull();
    const guards = Reflect.getMetadata('__guards__', SopController.prototype.inForce) as { name: string }[];
    expect(guards.map((g) => g.name)).toContain('InternalAuthGuard');
  });
});

describe('SelfSopController', () => {
  it('delegates, streams the PDF uncached, and carries no capability', async () => {
    const svc = {
      mine: jest.fn(),
      versionForSelf: jest.fn(),
      fileForSelf: jest.fn(async () => ({ body: PDF, fileName: 'a b"c.pdf' })),
      ack: jest.fn(),
    };
    const c = new SelfSopController(svc as never);
    c.mine(kepala);
    expect(svc.mine).toHaveBeenCalledWith(kepala);
    c.version(SOP1, kepala);
    expect(svc.versionForSelf).toHaveBeenCalledWith(kepala, SOP1);
    c.ack(SOP1, kepala);
    expect(svc.ack).toHaveBeenCalledWith(kepala, SOP1);
    const headers: Record<string, string> = {};
    const out = await c.file(SOP1, kepala, { setHeader: (k: string, v: string) => (headers[k] = v) } as never);
    expect(out.getStream()).toBeDefined();
    expect(headers).toEqual({ 'Content-Type': 'application/pdf', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment; filename="a_b_c.pdf"' });
    expect(Reflect.getMetadata('__headers__', SelfSopController.prototype.file)).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Cache-Control', value: 'no-store, private' })]),
    );
    for (const name of ['mine', 'version', 'file', 'ack'] as const) {
      expect(Reflect.getMetadata(SELF_SCOPED_KEY, SelfSopController.prototype[name])).toBe(true);
      expect(Reflect.getMetadata(CAPABILITY_KEY, SelfSopController.prototype[name])).toBeUndefined();
    }
  });
});

// ── dto ───────────────────────────────────────────────────────────────

describe('SOP DTOs', () => {
  const ok = { title: 'SOP isi ulang', effectiveFrom: TODAY, allDepots: false, depotIds: [D1], body: 'x' };
  const errors = async (cls: new () => object, plain: object) => (await validate(plainToInstance(cls, plain))).map((e) => e.property);

  it('accepts a well-formed version and refuses malformed fields', async () => {
    expect(await errors(CreateSopDto, ok)).toEqual([]);
    expect(await errors(CreateSopDto, { ...ok, title: 'ab' })).toEqual(['title']);
    expect(await errors(CreateSopDto, { ...ok, effectiveFrom: '28-11-2026' })).toEqual(['effectiveFrom']);
    expect(await errors(CreateSopDto, { ...ok, depotIds: ['nope'] })).toEqual(['depotIds']);
    expect(await errors(CreateSopDto, { ...ok, allDepots: 'yes' })).toEqual(['allDepots']);
    expect(await errors(CreateSopDto, { ...ok, depotIds: Array(201).fill(D1) })).toEqual(['depotIds']);
    expect(await errors(CreateSopDto, { ...ok, body: 'x'.repeat(50_001) })).toEqual(['body']);
    expect(await errors(SopVersionDto, { effectiveFrom: TODAY, allDepots: true, versionTitle: 'ab' })).toEqual(['versionTitle']);
    expect(await errors(SopVersionDto, { effectiveFrom: TODAY, allDepots: true, sizeBytes: -1, fileKey: FILE_KEY, fileName: 'a.pdf' })).toEqual(['sizeBytes']);
  });

  it('reads paging as integers and the in-force ids as a comma list', async () => {
    expect(plainToInstance(UnreadSopDto, { page: '2', pageSize: '30', depotId: D1 })).toMatchObject({ page: 2, pageSize: 30 });
    expect(await errors(UnreadSopDto, { pageSize: '101' })).toEqual(['pageSize']);
    const parsed = plainToInstance(InForceQueryDto, { depotId: D1, ids: `${SOP1}, ${SOP2},` });
    expect(parsed.ids).toEqual([SOP1, SOP2]);
    expect(await validate(parsed)).toEqual([]);
    expect(await errors(InForceQueryDto, { depotId: D1, ids: '' })).toEqual(['ids']);
    expect(await errors(InForceQueryDto, { depotId: D1, ids: 'x' })).toEqual(['ids']);
    expect(await errors(InForceQueryDto, { depotId: D1, ids: Array(61).fill(SOP1).join(',') })).toEqual(['ids']);
    expect(plainToInstance(InForceQueryDto, { depotId: D1, ids: [SOP1] }).ids).toEqual([SOP1]);
  });
});

// ── repository ────────────────────────────────────────────────────────

describe('SopPrismaRepository', () => {
  const write: SopVersionWrite = {
    title: 'SOP',
    body: 'x',
    fileKey: null,
    fileName: null,
    sizeBytes: null,
    effectiveFrom: new Date('2026-11-28T00:00:00.000Z'),
    allDepots: false,
    depotIds: [D1, D2],
    audienceSize: 3,
    publishedBy: 'ho-1',
  };
  const depots = { depots: { select: { depotId: true } } };

  function prisma() {
    const p = {
      sop: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
      sopVersion: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
      sopAck: { groupBy: jest.fn(), findMany: jest.fn(), upsert: jest.fn() },
      $transaction: jest.fn(),
    };
    p.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(p));
    return p;
  }

  it('creates the SOP, version 1 and its depots in one nested write', async () => {
    const p = prisma();
    const out = { id: 's1' };
    p.sop.create.mockResolvedValue(out);
    await expect(new SopPrismaRepository(p as never).create('SOP', 'ho-1', write)).resolves.toBe(out);
    const { depotIds, ...rest } = write;
    expect(p.sop.create).toHaveBeenCalledWith({
      data: { title: 'SOP', createdBy: 'ho-1', versions: { create: { versionNo: 1, ...rest, depots: { create: depotIds.map((depotId) => ({ depotId })) } } } },
      include: { versions: { include: depots, orderBy: { versionNo: 'desc' } } },
    });
  });

  it('numbers a new version max + 1 inside one transaction, from 1 when there is none', async () => {
    const p = prisma();
    const repo = new SopPrismaRepository(p as never);
    p.sop.findUnique.mockResolvedValue({ id: 's1' });
    p.sopVersion.aggregate.mockResolvedValue({ _max: { versionNo: 4 } });
    p.sopVersion.create.mockResolvedValue({ id: 'v5' });
    await expect(repo.addVersion('s1', write)).resolves.toEqual({ id: 'v5' });
    expect(p.sopVersion.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ sopId: 's1', versionNo: 5 }) }));
    p.sopVersion.aggregate.mockResolvedValue({ _max: { versionNo: null } });
    await repo.addVersion('s1', write);
    expect(p.sopVersion.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ versionNo: 1 }) }));
    p.sop.findUnique.mockResolvedValue(null);
    await expect(repo.addVersion('s1', write)).resolves.toBeNull();
  });

  it('reads SOPs and versions with their depots', async () => {
    const p = prisma();
    const repo = new SopPrismaRepository(p as never);
    p.sop.findUnique.mockResolvedValue(null);
    p.sop.findMany.mockResolvedValue([]);
    p.sopVersion.findUnique.mockResolvedValue(null);
    p.sopVersion.findMany.mockResolvedValue([]);
    await repo.findById('s1');
    expect(p.sop.findUnique).toHaveBeenCalledWith({ where: { id: 's1' }, include: { versions: { include: depots, orderBy: { versionNo: 'desc' } } } });
    await repo.list();
    expect(p.sop.findMany).toHaveBeenCalledWith({ orderBy: { createdAt: 'desc' }, include: { versions: { select: { id: true, sopId: true, versionNo: true, title: true, fileKey: true, fileName: true, sizeBytes: true, effectiveFrom: true, allDepots: true, audienceSize: true, publishedBy: true, createdAt: true, depots: { select: { depotId: true } } }, orderBy: { versionNo: 'desc' } } } });
    await repo.findVersion('v1');
    expect(p.sopVersion.findUnique).toHaveBeenCalledWith({ where: { id: 'v1' }, include: { ...depots, sop: true } });
    await repo.listVersions([SOP1]);
    expect(p.sopVersion.findMany).toHaveBeenCalledWith({ where: { sopId: { in: [SOP1] } }, include: { ...depots, sop: true }, orderBy: { versionNo: 'desc' } });
  });

  it('acknowledges with an upsert that keeps the first time, and reads my acks back', async () => {
    const p = prisma();
    p.sopAck.upsert.mockResolvedValue({ ackedAt: new Date('2026-11-28T01:00:00.000Z') });
    const repo = new SopPrismaRepository(p as never);
    await expect(repo.ack('v1', 'e1')).resolves.toEqual({ ackedAt: new Date('2026-11-28T01:00:00.000Z') });
    expect(p.sopAck.upsert).toHaveBeenCalledWith({
      where: { versionId_employeeId: { versionId: 'v1', employeeId: 'e1' } },
      create: { versionId: 'v1', employeeId: 'e1' },
      update: {},
      select: { ackedAt: true },
    });
    await expect(repo.ackedAt('e1', [])).resolves.toEqual(new Map());
    p.sopAck.findMany.mockResolvedValue([{ versionId: 'v1', ackedAt: new Date('2026-11-28T01:00:00.000Z') }]);
    await expect(repo.ackedAt('e1', ['v1', 'v2'])).resolves.toEqual(new Map([['v1', new Date('2026-11-28T01:00:00.000Z')]]));
    expect(p.sopAck.findMany).toHaveBeenCalledWith({ where: { employeeId: 'e1', versionId: { in: ['v1', 'v2'] } }, select: { versionId: true, ackedAt: true } });
  });

  it('counts acknowledgements per version and lists who acknowledged', async () => {
    const p = prisma();
    const repo = new SopPrismaRepository(p as never);
    await expect(repo.countAcks([])).resolves.toEqual(new Map());
    expect(p.sopAck.groupBy).not.toHaveBeenCalled();
    p.sopAck.groupBy.mockResolvedValue([{ versionId: 'v1', _count: { _all: 3 } }]);
    await expect(repo.countAcks(['v1', 'v2'])).resolves.toEqual(new Map([['v1', 3]]));
    p.sopAck.findMany.mockResolvedValue([{ employeeId: 'e1' }, { employeeId: 'e2' }]);
    await expect(repo.listAckedEmployeeIds('v1')).resolves.toEqual(['e1', 'e2']);
    expect(p.sopAck.findMany).toHaveBeenCalledWith({ where: { versionId: 'v1' }, select: { employeeId: true } });
  });
});
