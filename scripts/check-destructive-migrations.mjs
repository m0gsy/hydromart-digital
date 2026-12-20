#!/usr/bin/env node
/**
 * Audit OPS-1: deploy applies a merge's migrations by itself, before the new code starts
 * (scripts/deploy.sh, block B-20). A failed health check then rolls the CODE back and leaves
 * the schema migrated, so the release being rolled back to must still run on the new schema.
 * A migration that drops, renames or retypes something breaks that release, and a DROP also
 * loses data that no rollback brings back.
 *
 * So a migration that does any of that must say, in its own file, that somebody decided it:
 *
 *     -- destructive-migration-approved: <why, and which release stopped using it>
 *
 * Flagged: DROP TABLE/SCHEMA/TYPE, ALTER TABLE ... DROP <column>, ALTER TABLE/TYPE ... RENAME,
 * ALTER COLUMN ... TYPE, TRUNCATE, DELETE FROM. Not flagged: dropping a constraint, default,
 * NOT NULL or index, and renaming an index, because none of those loses data or breaks a reader.
 *
 * Migrations already on production are grandfathered by name: rewriting history would not
 * un-apply them. Every other migration is checked, whatever its name, so a new folder cannot
 * slip past a date cutoff.
 *
 *   node scripts/check-destructive-migrations.mjs
 *
 * Exit 0 = every destructive migration is approved; 1 = one is not.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** service/migration folders that were applied to production before this check existed. */
const GRANDFATHERED = new Set([
  // Listed by `--list` on 2026-12-20. Never add a new migration here: give it the marker.
  'admin-service/20261016100000_drop_dead_feature_flags',
  'auth-service/20260730120000_rename_roles_hierarchy',
  'auth-service/20261022100000_custom_roles',
  'customer-service/20261208160000_b2b_pondok_not_pesantren',
  'depot-service/20260804190100_service_setting_depot_fk',
  'depot-service/20260821140000_gallon_issue_deposit_decimal',
  'depot-service/20260827100000_gallon_return_order_unique',
  'hr-service/0015_employee_role_and_status',
  'hr-service/20260803160000_service_settings_unique',
  'order-service/0003_status_history_actor_text',
]);

const MARKER = /^--[ \t]*destructive-migration-approved:[ \t]*\S/m;

/** Text with comments and string literals removed, quoted identifiers replaced by a token. */
function normalise(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, ' ident ')
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

const ALLOWED_DROP = /^(CONSTRAINT|DEFAULT|NOT NULL|IDENTITY|EXPRESSION)\b/;

/** What a statement destroys, or null. */
function destructive(statement) {
  if (/\bDROP (TABLE|SCHEMA|TYPE)\b/.test(statement)) return 'DROP TABLE/SCHEMA/TYPE';
  if (/\bTRUNCATE\b/.test(statement)) return 'TRUNCATE';
  if (/\bDELETE FROM\b/.test(statement)) return 'DELETE FROM';
  if (/\bALTER (TABLE|TYPE)\b/.test(statement) && /\bRENAME (?!CONSTRAINT\b)/.test(statement)) return 'RENAME';
  if (/\bALTER COLUMN \S+ (SET DATA )?TYPE\b/.test(statement)) return 'ALTER COLUMN ... TYPE';
  if (/\bALTER TABLE\b/.test(statement)) {
    for (const m of statement.matchAll(/\bDROP (?:IF EXISTS )?/g)) {
      const rest = statement.slice(m.index + m[0].length);
      if (!ALLOWED_DROP.test(rest)) return 'ALTER TABLE ... DROP COLUMN';
    }
  }
  return null;
}

function findings(sql) {
  const found = new Set();
  for (const statement of normalise(sql).split(';')) {
    const what = destructive(statement);
    if (what) found.add(what);
  }
  return [...found];
}

const problems = [];
let destructiveCount = 0;
const report = process.argv.includes('--list');

for (const service of existsSync('services') ? readdirSync('services') : []) {
  const dir = join('services', service, 'prisma', 'migrations');
  if (!existsSync(dir)) continue;
  for (const migration of readdirSync(dir)) {
    const file = join(dir, migration, 'migration.sql');
    if (!existsSync(file)) continue;
    const sql = readFileSync(file, 'utf8');
    const what = findings(sql);
    if (what.length === 0) continue;
    destructiveCount++;
    const id = `${service}/${migration}`;
    if (report) {
      console.log(`${id}: ${what.join(', ')}`);
      continue;
    }
    if (GRANDFATHERED.has(id) || MARKER.test(sql)) continue;
    problems.push(
      `${id}: ${what.join(', ')} without "-- destructive-migration-approved: <reason>". ` +
        'Deploy applies it before the new code starts, and a rollback keeps the schema, so the ' +
        'previous release must not use what this removes. Ship the code change first, then the ' +
        'migration with the marker.',
    );
  }
}

if (report) process.exit(0);
if (problems.length > 0) {
  console.error('Destructive-migration check FAILED:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`Destructive-migration check OK (${destructiveCount} destructive migration(s), all approved or grandfathered).`);
