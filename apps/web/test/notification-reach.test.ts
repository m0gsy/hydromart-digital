import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { pushTarget } from '@/lib/notification-access';
import { canOpenRoute } from '@/lib/route-access';
import { notificationHome } from '@/lib/roles';

/**
 * Every screen crm-service can point a notification at, for every role that can be sent one: the tap
 * (tray, toast, list) must end on a screen THAT ROLE MAY OPEN. Twenty-two combinations of role and
 * notification ended on a page that refused the reader, because a depot alert reaches everybody who may
 * decide it, and not only the roles that may open its screen.
 *
 * Reads the destinations out of crm's own source, so a new screen pointed at there is held to this too.
 */
const DESTINATIONS = readFileSync(
  join(__dirname, '../../../services/crm-service/src/domain/notification-destination.ts'),
  'utf8',
);

const PATHS = [
  ...new Set(
    DESTINATIONS.split('\n')
      // Code only: the comments name paths too, with wildcards.
      .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
      .flatMap((line) => [...line.matchAll(/['"`](\/[a-z][a-z0-9/-]*)/g)].map((m) => m[1]!.replace(/\/$/, ''))),
  ),
].sort();

const ROLES = [
  'CUSTOMER',
  'STAFF_DEPOT',
  'KEPALA_DEPOT',
  'ASSISTANT_SUPERVISOR',
  'SUPERVISOR',
  'MANAGER',
  'DIREKTUR',
  'FRANCHISE_OWNER',
  'HEAD_OFFICE',
  'FINANCE',
  'HR',
  'MARKETING',
  'SUPER_ADMIN',
];

/** The page part of a target: the query is not part of whether a screen opens. */
const pageOf = (target: string) => target.split('?')[0]!;

describe('a notification tap never ends on a screen its reader is refused', () => {
  it('reads a believable number of destinations from crm (the parse itself works)', () => {
    expect(PATHS.length).toBeGreaterThan(20);
    expect(PATHS).toContain('/dashboard/inventory');
    expect(PATHS).toContain('/hr/leave');
  });

  for (const role of ROLES) {
    it(`${role}: every destination opens a screen this role may open`, () => {
      const dead: string[] = [];
      for (const path of PATHS) {
        for (const destination of [path, `${path}?id=00000000-0000-4000-8000-000000000000`]) {
          const target = pushTarget(destination, role, 'n-1');
          if (!canOpenRoute(pageOf(target), role)) dead.push(`${destination} -> ${target}`);
        }
      }
      expect(dead).toEqual([]);
    });

    it(`${role}: a screen it is refused ends on its own list, with the notification opened on top`, () => {
      const home = notificationHome(role);
      expect(canOpenRoute(home, role)).toBe(true);
      const refused = PATHS.find((p) => !canOpenRoute(p, role));
      if (!refused) return; // this role may open every destination
      const target = pushTarget(refused, role, 'n-1');
      // Either a sibling screen it may open (the other console's twin), or its list with ?n= to open the row.
      expect(canOpenRoute(pageOf(target), role)).toBe(true);
      if (pageOf(target) === home) expect(target).toBe(`${home}?n=n-1`);
    });
  }

  it('opens the notification itself when this app build does not carry the screen', () => {
    for (const role of ['ASSISTANT_SUPERVISOR', 'MANAGER', 'STAFF_DEPOT']) {
      expect(pushTarget('/', role, 'n-1')).toBe(`${notificationHome(role)}?n=n-1`);
    }
    expect(pushTarget('/', 'MANAGER')).toBe('/'); // an ordinary link home stays one
  });

  it('leaves a tap with no reader (signed out) on the screen it named', () => {
    expect(pushTarget('/hq/refunds', null, 'n-1')).toBe('/hq/refunds');
  });
});
