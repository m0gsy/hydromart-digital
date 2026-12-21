// Audit-trail program, step 0: the guard on audit_logs, proved on the real stack with the real service roles.
// A row too young to go cannot be deleted (365 days, or 3650 for money, price, pay and access rows), and
// one old enough can. The migration (20261221100000_audit_trail_columns, auth and hr) creates the trigger;
// this deletes as hd_auth and hd_hr, the way the services do.
//
//   run.mjs calls checkAuditGuard() after createServiceRoles(): the tables exist and the roles are made.
import { spawnSync } from 'node:child_process';

const win = process.platform === 'win32';
const TAG = 'audit-guard-test';
const ID = {
  young: 'a0000000-0000-4000-8000-0000000000a1',
  plain400: 'a0000000-0000-4000-8000-0000000000a2',
  long400: 'a0000000-0000-4000-8000-0000000000a3',
  long3700: 'a0000000-0000-4000-8000-0000000000a4',
};
const ago = (days) => `(now() AT TIME ZONE 'UTC') - interval '${days} days'`;

/** The default runner: psql in the compose Postgres, as the superuser. A test can pass its own. */
function psql(compose, db, sql) {
  const r = spawnSync(
    'docker',
    ['compose', ...compose, 'exec', '-T', 'postgres', 'psql', '-X', '-q', '-t', '-A', '-U', 'hydromart', '-d', db, '-c', sql],
    { encoding: 'utf8', shell: win },
  );
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** One table: where its rows' time column is, and the columns an insert has to name. */
const TABLES = [
  { db: 'hydromart_auth', role: 'hd_auth', time: 'createdAt', extra: ['"success"', 'true'] },
  { db: 'hydromart_hr', role: 'hd_hr', time: 'at', extra: ['"entity"', "'x'"] },
];

async function checkOne(exec, { db, role, time, extra }) {
  const failures = [];
  // A rerun after a crashed run starts clean: the superuser lifts the guard for its own cleanup only.
  const clean = () =>
    exec(db, `ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_guard_delete; DELETE FROM audit_logs WHERE "action" = '${TAG}'; ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_guard_delete;`);
  await clean();
  const row = (id, days, long) => `('${id}', '${TAG}', ${extra[1]}, ${ago(days)}, ${long})`;
  const seed = await exec(
    db,
    `INSERT INTO audit_logs ("id", "action", ${extra[0]}, "${time}", "longKeep") VALUES ` +
      [row(ID.young, 10, false), row(ID.plain400, 400, false), row(ID.long400, 400, true), row(ID.long3700, 3700, true)].join(', '),
  );
  if (!seed.ok) return [`${db}: could not seed the guard rows: ${seed.out.trim()}`];
  try {
    const del = (id) => exec(db, `SET ROLE ${role}; DELETE FROM audit_logs WHERE "id" = '${id}' RETURNING "id"`);
    const refuses = async (name, id, words) => {
      const r = await del(id);
      if (r.ok || !r.out.includes(words)) failures.push(`${db}: ${name} should be refused with "${words}", got: ${r.out.trim()}`);
    };
    const allows = async (name, id) => {
      const r = await del(id);
      if (!r.ok || !r.out.includes(id)) failures.push(`${db}: ${name} should be deleted, got: ${r.out.trim()}`);
    };
    await refuses('a 10-day-old row', ID.young, 'kept at least 365 days');
    await refuses('a 400-day-old money or access row', ID.long400, 'kept 3650 days');
    await allows('a 400-day-old ordinary row', ID.plain400);
    await allows('a 3700-day-old money or access row', ID.long3700);
  } finally {
    await clean();
  }
  return failures;
}

/**
 * The other half: a row of the trail is never changed by a service role. auth-service changes none; hr-service
 * may empty the `before`/`after` snapshots of a departed employee and nothing else.
 */
async function checkUpdates(exec) {
  const failures = [];
  const clean = (db) =>
    exec(db, `ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_guard_delete; DELETE FROM audit_logs WHERE "action" = '${TAG}-update'; ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_guard_delete;`);
  const id = 'a0000000-0000-4000-8000-0000000000b1';
  for (const { db, role, time, extra } of TABLES) {
    await clean(db);
    const seed = await exec(
      db,
      `INSERT INTO audit_logs ("id", "action", ${extra[0]}, "${time}", "longKeep") VALUES ('${id}', '${TAG}-update', ${extra[1]}, ${ago(10)}, false)`,
    );
    if (!seed.ok) {
      failures.push(`${db}: could not seed the update-guard row: ${seed.out.trim()}`);
      continue;
    }
    try {
      const change = (set) => exec(db, `SET ROLE ${role}; UPDATE audit_logs SET ${set} WHERE "id" = '${id}' RETURNING "id"`);
      const refused = await change(`"action" = 'rewritten'`);
      if (refused.ok || !refused.out.includes('never changed') && !refused.out.includes('may be scrubbed')) {
        failures.push(`${db}: changing a row of the trail should be refused, got: ${refused.out.trim()}`);
      }
      const when = await change(`"${time}" = ${ago(900)}`);
      if (when.ok) failures.push(`${db}: moving a row back in time should be refused, got: ${when.out.trim()}`);
      if (db === 'hydromart_hr') {
        const scrub = await change(`"before" = NULL, "after" = NULL`);
        if (!scrub.ok || !scrub.out.includes(id)) failures.push(`${db}: scrubbing the snapshots should be allowed, got: ${scrub.out.trim()}`);
      }
    } finally {
      await clean(db);
    }
  }
  return failures;
}

/** Returns 0 when the guard holds on both databases, 1 (after printing why) when it does not. */
export async function checkAuditGuard(
  compose = ['-f', 'docker-compose.yml', '-f', 'docker-compose.test.yml'],
  exec = (db, sql) => psql(compose, db, sql),
) {
  const failures = [...(await Promise.all(TABLES.map((t) => checkOne(exec, t)))).flat(), ...(await checkUpdates(exec))];
  for (const f of failures) console.error(`audit-guard: ${f}`);
  if (failures.length === 0) console.log('audit-guard: audit_logs refuses early deletion and any change on auth and hr (hr may scrub its snapshots), and allows deletion once due');
  return failures.length === 0 ? 0 : 1;
}
