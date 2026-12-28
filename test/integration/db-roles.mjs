// DB-1: the test stack (docker-compose.test.yml) connects every service as its own login role,
// hd_<service>, the way production will. The roles are made here with the SAME file production runs,
// infra/db/service-roles.sql, and the throwaway passwords docker-compose.test.yml names, so the e2e suite
// proves the grants before production ever uses them. The migrations and the seeds keep the superuser.
//
//   node test/integration/db-roles.mjs   (repo root; after db:migrate, before the services start)
//
// run.mjs calls createServiceRoles() itself, after its own migrate: that covers the integration, UAT and
// load stacks. ci.yml's e2e job migrates inline and runs this file.
//
// F-010: the services' keys for each other are made here as well, by the code production's deploy runs and
// from a throwaway key. No container of this stack is given that key itself, so a call that
// infra/service-calls.json does not allow fails here first.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { writeServiceKeys } = createRequire(import.meta.url)('../../scripts/service-keys.cjs');

/** Writes every service's key file and returns the values, for a test that calls a service from outside. */
export const makeServiceKeys = () => writeServiceKeys('itest-shared-internal-key-0123456789');

// The 16 services that own a database, then the Postgres exporter. Password: itest-hd-<name>-password.
const ROLES = [
  'auth',
  'customer',
  'product',
  'order',
  'payment',
  'delivery',
  'depot',
  'loyalty',
  'promo',
  'referral',
  'crm',
  'recommendation',
  'forecast',
  'payout',
  'admin',
  'hr',
  'exporter',
];

/** Runs the SQL as the superuser in the compose Postgres. Returns the exit status (0 = made). */
export function createServiceRoles(
  compose = ['-f', 'docker-compose.yml', '-f', 'docker-compose.test.yml'],
) {
  makeServiceKeys();
  // The values are on this command line on purpose: they are test passwords, and docker-compose.test.yml
  // already carries them in the clear. Production hands psql the NAMES only (scripts/ensure-db-roles.sh).
  const env = ROLES.flatMap((role) => [
    '-e',
    `HD_DB_${role.toUpperCase()}_PASSWORD=itest-hd-${role}-password`,
  ]);
  const r = spawnSync(
    'docker',
    [
      'compose',
      ...compose,
      'exec',
      '-T',
      ...env,
      'postgres',
      'psql',
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'hydromart',
      '-d',
      'postgres',
      '-f',
      '-',
    ],
    {
      input: readFileSync(new URL('../../infra/db/service-roles.sql', import.meta.url)),
      stdio: ['pipe', 'inherit', 'inherit'],
      shell: process.platform === 'win32',
    },
  );
  return r.status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = createServiceRoles();
