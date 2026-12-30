import { ServiceUnavailableException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { ClosingNotice, ClosingNoticeService } from '../../src/application/services/closing-notice.service';
import {
  businessDateLabel,
  closingSummary,
  notClosedDigest,
  rupiah,
} from '../../src/domain/closing-notice';
import { destinationFor } from '../../src/domain/notification-destination';
import {
  NotificationEvent,
  OPS_EVENTS,
  OVERSEER_EVENTS,
  PERSONAL_OPS_EVENTS,
  STAFF_TOGGLE_FOR_EVENT,
  renderMessage,
  templateFor,
} from '../../src/domain/notification-event';
import { STAFF_EMAIL_TEMPLATES } from '../../src/domain/staff-email';
import { ClosingNoticeController } from '../../src/modules/closing-notice.controller';
import { ClosingNoticeDto } from '../../src/modules/dto/notification.dto';

const DEPOT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const DATE = '2026-12-27';
const AT = '2026-12-27T13:05:00.000Z';
const FIGURES = { gallons: 70, revenueIdr: 475_000, expectedIdr: 431_000, depositedIdr: 322_000 };
const SUMMARY = '70 galon, omzet Rp475.000; setor Rp322.000 dari Rp431.000, selisih -Rp109.000';
const closed: ClosingNotice = { kind: 'CLOSED', depotId: DEPOT, depotName: 'Depot Satu', date: DATE, closedAt: AT, ...FIGURES };
const open: ClosingNotice = {
  kind: 'NOT_CLOSED',
  date: DATE,
  depots: [
    { depotId: DEPOT, depotName: 'Depot Satu' },
    { depotId: OTHER, depotName: 'Depot Dua' },
  ],
};

describe('closing notice texts', () => {
  it('writes rupiah with dot thousands and a leading minus, and a business day in Indonesian', () => {
    expect(rupiah(475_000)).toBe('Rp475.000');
    expect(rupiah(-109_000)).toBe('-Rp109.000');
    expect(rupiah(1_250_000)).toBe('Rp1.250.000');
    expect(rupiah(0)).toBe('Rp0');
    expect(businessDateLabel('2026-12-27')).toBe('27 Des 2026');
    expect(businessDateLabel('2027-01-05')).toBe('5 Jan 2027');
    expect(businessDateLabel('2027-08-31')).toBe('31 Agu 2027');
  });

  it('sums up a close: sales, then the cash against what was owed', () => {
    expect(closingSummary(FIGURES)).toBe(SUMMARY);
    expect(closingSummary({ ...FIGURES, depositedIdr: 431_000 })).toBe(
      '70 galon, omzet Rp475.000; setor Rp431.000 dari Rp431.000, pas',
    );
    expect(closingSummary({ ...FIGURES, depositedIdr: 436_000 })).toBe(
      '70 galon, omzet Rp475.000; setor Rp436.000 dari Rp431.000, selisih Rp5.000',
    );
    expect(closingSummary({ ...FIGURES, gallons: null, depositedIdr: null })).toBe(
      'penjualan belum terbaca; uang setoran belum diisi',
    );
    expect(closingSummary({ ...FIGURES, revenueIdr: null, expectedIdr: null })).toBe(
      'penjualan belum terbaca; setor Rp322.000, yang harus disetor belum terhitung',
    );
  });

  it('names at most ten depots that have not closed, then counts the rest', () => {
    expect(notClosedDigest('2026-12-30', ['Depot A', 'Depot B', 'Depot C'])).toBe(
      '3 depot belum tutup buku 30 Des 2026: Depot A, Depot B, Depot C',
    );
    const many = Array.from({ length: 12 }, (_, n) => `D${n + 1}`);
    expect(notClosedDigest('2026-12-30', many)).toBe(
      '12 depot belum tutup buku 30 Des 2026: D1, D2, D3, D4, D5, D6, D7, D8, D9, D10, dan 2 lainnya',
    );
    expect(notClosedDigest('2026-12-30', many.slice(0, 10))).not.toContain('lainnya');
  });
});

/** hq-off never turned the switch on (no saved row reads the same), spv is the overseer and holds an HQ role. */
const ROLES: Record<string, string> = {
  ho: 'HEAD_OFFICE',
  dir: 'DIREKTUR',
  root: 'SUPER_ADMIN',
  'hq-off': 'HEAD_OFFICE',
  spv: 'HEAD_OFFICE',
  left: 'STAFF_DEPOT',
};

function build(
  over: {
    off?: string[] | Error;
    /** Accounts that turned "Ringkasan harian depot" off: the depot row's own push skips them. */
    summaryOff?: string[] | Error;
    noPrefs?: boolean;
    existing?: string[];
    fails?: string;
    staff?: string[] | Error;
  } = {},
) {
  const notifyOnce = jest.fn(
    async (_e: unknown, _p: unknown, _v: unknown, _c: unknown, _d: unknown, key: string) => {
      if (over.fails && key.endsWith(over.fails)) throw new Error('boom');
      return { record: { id: 'row' }, created: !over.existing?.includes(key) };
    },
  );
  const pushDisabled = jest.fn(async (_ids: string[], toggle: string, _strict?: boolean) => {
    const answer = toggle === 'dailySummary' ? (over.summaryOff ?? []) : (over.off ?? ['hq-off']);
    if (answer instanceof Error) throw answer;
    return new Set(answer);
  });
  const staffIdsByRoles = jest.fn(async () => [...Object.keys(ROLES), 'gone']);
  const rolesOf = jest.fn(async (ids: readonly string[]) => new Map(ids.map((i) => [i, ROLES[i]])));
  const service = new ClosingNoticeService(
    { notifyOnce } as never,
    { staffIdsByRoles, rolesOf, profileOf: jest.fn() },
    {
      staffIdsForDepot: jest.fn(async () => {
        if (over.staff instanceof Error) throw over.staff;
        return over.staff ?? ['kepala'];
      }),
    },
    { overseersOfDepot: jest.fn(async () => ['spv']) },
    over.noPrefs ? undefined : { pushDisabled },
  );
  const rows = () => notifyOnce.mock.calls.map((c) => [c[0], c[3], c[4], c[5]]);
  return { service, notifyOnce, pushDisabled, staffIdsByRoles, rows };
}

describe('ClosingNoticeService, a closed day', () => {
  it('files the depot row once, then one digest row per account that asked and was not already told', async () => {
    const { service, rows, notifyOnce, pushDisabled, staffIdsByRoles } = build();
    await expect(service.run(closed)).resolves.toEqual({ depots: 1, notified: 1, digest: 3 });

    const base = `${DEPOT}:${DATE}:${AT}`;
    expect(rows()).toEqual([
      [NotificationEvent.DEPOT_DAY_CLOSED, null, DEPOT, `closing-closed:${base}`],
      [NotificationEvent.CLOSING_DIGEST, 'ho', null, `closing-digest:${base}:ho`],
      [NotificationEvent.CLOSING_DIGEST, 'dir', null, `closing-digest:${base}:dir`],
      [NotificationEvent.CLOSING_DIGEST, 'root', null, `closing-digest:${base}:root`],
    ]);
    expect(notifyOnce.mock.calls[0][2]).toEqual({
      depot: 'Depot Satu',
      date: '27 Des 2026',
      summary: SUMMARY,
      depotId: DEPOT,
    });
    expect(notifyOnce.mock.calls[1][2]).toEqual({ summary: `Depot Satu 27 Des 2026: ${SUMMARY}`, depotId: DEPOT });
    expect(staffIdsByRoles).toHaveBeenCalledWith(['HEAD_OFFICE', 'DIREKTUR', 'SUPER_ADMIN']);
    // An account that is suspended, or whose role is no longer network-wide, is not even asked about.
    expect(pushDisabled).toHaveBeenCalledWith(['ho', 'dir', 'root', 'hq-off', 'spv'], 'closingDigest', true);
  });

  // spv oversees the depot and asked for the digest. The depot row pushes them, unless they turned
  // "Ringkasan harian depot" off: then the digest is the only way they hear of the close.
  it('keeps the digest for an overseer whose depot push is switched off', async () => {
    const base = `${DEPOT}:${DATE}:${AT}`;
    const { service, rows, pushDisabled } = build({ summaryOff: ['spv'] });
    await expect(service.run(closed)).resolves.toEqual({ depots: 1, notified: 1, digest: 4 });
    expect(rows().map((r) => r[1])).toEqual([null, 'ho', 'dir', 'root', 'spv']);
    expect(rows()[4]).toEqual([NotificationEvent.CLOSING_DIGEST, 'spv', null, `closing-digest:${base}:spv`]);
    // asked strictly, and only about the accounts that are on both lists
    expect(pushDisabled).toHaveBeenLastCalledWith(['spv'], 'dailySummary', true);
  });

  it('asks about no depot switch when no digest reader is on the depot side', async () => {
    const { service, pushDisabled } = build({ off: ['hq-off', 'spv'] });
    await expect(service.run(closed)).resolves.toEqual({ depots: 1, notified: 1, digest: 3 });
    expect(pushDisabled).toHaveBeenCalledTimes(1);
  });

  it('answers 503 and sends no digest when the depot switch cannot be read', async () => {
    const { service, rows } = build({ summaryOff: new Error('admin down') });
    await expect(service.run(closed)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(rows().map((r) => r[0])).toEqual([NotificationEvent.DEPOT_DAY_CLOSED]);
  });

  it('files nothing twice on a retry', async () => {
    const base = `${DEPOT}:${DATE}:${AT}`;
    const { service } = build({ existing: [`closing-closed:${base}`, `closing-digest:${base}:ho`] });
    await expect(service.run(closed)).resolves.toEqual({ depots: 1, notified: 0, digest: 2 });
  });

  it.each([
    ['the switches cannot be read', { off: new Error('admin down') }],
    ['the switches are not wired', { noPrefs: true }],
    ['the depot roster cannot be read', { staff: new Error('auth down') }],
  ])('answers 503 and sends no digest when %s, keeping the depot row', async (_why, over) => {
    const { service, rows } = build(over);
    await expect(service.run(closed)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(rows().map((r) => r[0])).toEqual([NotificationEvent.DEPOT_DAY_CLOSED]);
  });

  it('answers 503 when a row could not be filed, after trying the others', async () => {
    const { service, notifyOnce } = build({ fails: ':dir' });
    await expect(service.run(closed)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(notifyOnce).toHaveBeenCalledTimes(4);
  });
});

describe('ClosingNoticeService, the 22:00 list', () => {
  it('reminds each depot and sends each digest reader one row naming them all', async () => {
    const { service, rows, notifyOnce } = build();
    // The overseer filter is a close's: this list is about many depots, and spv asked for it.
    await expect(service.run(open)).resolves.toEqual({ depots: 2, notified: 2, digest: 4 });
    expect(rows()).toEqual([
      [NotificationEvent.DEPOT_NOT_CLOSED, null, DEPOT, `closing-not-closed:${DEPOT}:${DATE}`],
      [NotificationEvent.DEPOT_NOT_CLOSED, null, OTHER, `closing-not-closed:${OTHER}:${DATE}`],
      ...['ho', 'dir', 'root', 'spv'].map((id) => [
        NotificationEvent.CLOSING_DIGEST,
        id,
        null,
        `closing-digest-open:${DATE}:${id}`,
      ]),
    ]);
    expect(notifyOnce.mock.calls[0][2]).toEqual({ depot: 'Depot Satu', date: '27 Des 2026', depotId: DEPOT });
    expect(notifyOnce.mock.calls[2][2]).toEqual({
      summary: '2 depot belum tutup buku 27 Des 2026: Depot Satu, Depot Dua',
    });
  });

  it('says nothing about an empty list, and answers 503 without a digest when the switches are unreadable', async () => {
    const quiet = build();
    await expect(quiet.service.run({ kind: 'NOT_CLOSED', date: DATE, depots: [] })).resolves.toEqual({
      depots: 0,
      notified: 0,
      digest: 0,
    });
    expect(quiet.notifyOnce).not.toHaveBeenCalled();

    const blind = build({ off: new Error('admin down') });
    await expect(blind.service.run(open)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(blind.rows().map((r) => r[0])).toEqual([
      NotificationEvent.DEPOT_NOT_CLOSED,
      NotificationEvent.DEPOT_NOT_CLOSED,
    ]);
  });
});

describe('closing notice events', () => {
  it('are staff events with the right audience, switch and screen, and no email', () => {
    const { DEPOT_DAY_CLOSED, DEPOT_NOT_CLOSED, CLOSING_DIGEST } = NotificationEvent;
    for (const e of [DEPOT_DAY_CLOSED, DEPOT_NOT_CLOSED, CLOSING_DIGEST]) {
      expect(OPS_EVENTS).toContain(e);
      expect(STAFF_EMAIL_TEMPLATES[e]).toBeUndefined();
    }
    expect(OVERSEER_EVENTS).toEqual(expect.arrayContaining([DEPOT_DAY_CLOSED, DEPOT_NOT_CLOSED]));
    expect(OVERSEER_EVENTS).not.toContain(CLOSING_DIGEST);
    expect(PERSONAL_OPS_EVENTS).toContain(CLOSING_DIGEST);
    expect(PERSONAL_OPS_EVENTS).not.toContain(DEPOT_DAY_CLOSED);
    expect(STAFF_TOGGLE_FOR_EVENT[DEPOT_DAY_CLOSED]).toBe('dailySummary');
    expect(STAFF_TOGGLE_FOR_EVENT[CLOSING_DIGEST]).toBe('closingDigest');
    expect(STAFF_TOGGLE_FOR_EVENT[DEPOT_NOT_CLOSED]).toBeUndefined();

    // A depot's name begins with "Depot" already, so the sentence does not add one.
    const vars = { depot: 'Depot Satu', date: '27 Des 2026', summary: 'S' };
    expect(renderMessage(templateFor(DEPOT_DAY_CLOSED, 'id'), vars)).toBe('Depot Satu tutup buku 27 Des 2026: S.');
    expect(renderMessage(templateFor(DEPOT_NOT_CLOSED, 'id'), vars)).toBe(
      'Depot Satu belum tutup buku untuk 27 Des 2026. Buka Laporan harian lalu tutup hari ini.',
    );
    expect(renderMessage(templateFor(CLOSING_DIGEST, 'id'), vars)).toBe('Laporan closing: S.');
    expect(renderMessage(templateFor(DEPOT_DAY_CLOSED, 'en'), vars)).toBe('Depot Satu closed its day 27 Des 2026: S.');
    for (const e of [DEPOT_DAY_CLOSED, DEPOT_NOT_CLOSED, CLOSING_DIGEST]) {
      expect(renderMessage(templateFor(e, 'en'), vars)).not.toContain('{{');
      expect(renderMessage(templateFor(e, 'id'), vars)).not.toContain('Depot Depot');
    }

    for (const e of [DEPOT_DAY_CLOSED, DEPOT_NOT_CLOSED]) {
      expect(destinationFor(e, {}, { depotId: DEPOT })).toBe(`/dashboard/reports?depot=${DEPOT}`);
      expect(destinationFor(e)).toBe('/dashboard/reports');
    }
    expect(destinationFor(CLOSING_DIGEST, { depotId: DEPOT })).toBe(`/dashboard/reports?depot=${DEPOT}`);
    expect(destinationFor(CLOSING_DIGEST, { depotId: 'not-a-uuid' })).toBe('/dashboard/reports');
    expect(destinationFor(CLOSING_DIGEST)).toBe('/dashboard/reports');
  });
});

describe('ClosingNoticeController', () => {
  it('hands the body to the service, and is open to the internal key only', async () => {
    const run = jest.fn(async () => ({ depots: 1, notified: 1, digest: 0 }));
    const controller = new ClosingNoticeController({ run } as never);
    await expect(controller.closingNotice(closed as ClosingNoticeDto)).resolves.toEqual({
      depots: 1,
      notified: 1,
      digest: 0,
    });
    expect(run).toHaveBeenCalledWith(closed);
    const handler = ClosingNoticeController.prototype.closingNotice;
    expect(Reflect.getMetadata('path', handler)).toBe('internal/closing-notice');
    expect(Reflect.getMetadata('__guards__', handler).map((g: { name: string }) => g.name)).toEqual([
      'InternalAuthGuard',
    ]);
  });

  const errors = (body: unknown) =>
    validate(plainToInstance(ClosingNoticeDto, body), { whitelist: true, forbidNonWhitelisted: true });

  it('accepts both kinds, with figures that are unknown or negative', async () => {
    expect(await errors(closed)).toEqual([]);
    expect(
      await errors({ ...closed, gallons: null, revenueIdr: null, expectedIdr: -5_000, depositedIdr: null }),
    ).toEqual([]);
    expect(await errors(open)).toEqual([]);
  });

  it('refuses a body that is not exactly one of them', async () => {
    const without = { ...closed } as Record<string, unknown>;
    delete without.gallons;
    for (const bad of [
      without,
      { ...closed, kind: 'OTHER' },
      { ...closed, depotId: 'nope' },
      { ...closed, depotName: '' },
      { ...closed, depotName: 'x'.repeat(201) },
      { ...closed, date: '27-12-2026' },
      { ...closed, date: '2026-13-01' },
      { ...closed, closedAt: 'yesterday' },
      { ...closed, revenueIdr: 1.5 },
      { ...closed, extra: 1 },
      { ...open, depots: undefined },
      { ...open, depots: [{ depotId: 'nope', depotName: 'x' }] },
      { ...open, depots: Array.from({ length: 501 }, () => ({ depotId: DEPOT, depotName: 'x' })) },
    ]) {
      expect((await errors(bad)).length).toBeGreaterThan(0);
    }
  });
});
