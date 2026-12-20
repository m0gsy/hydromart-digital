#!/usr/bin/env bash
# The runnable check for scripts/check-destructive-migrations.mjs.
#
#   bash scripts/check-destructive-migrations.test.sh
#
# A gate that has never gone red proves nothing, so this builds a throwaway tree of
# migrations and shows the gate red for each destructive shape and green for the harmless
# ones that look similar (dropping a constraint, renaming one, a column named "type").
set -uo pipefail
# CI invokes this as `bash -e file`; the negative cases below are SUPPOSED to exit non-zero.
set +e
cd "$(dirname "$0")/.."
GATE="$PWD/scripts/check-destructive-migrations.mjs"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fails=0
ok() { echo "  ok   $1"; }
bad() {
  echo "  FAIL $1"
  fails=$((fails + 1))
}

DIR="$WORK/services/demo-service/prisma/migrations"

# Writes one migration (stdin) into a fresh tree and runs the gate there.
case_sql() {
  rm -rf "$WORK/services"
  mkdir -p "$DIR/20990101000000_case"
  cat > "$DIR/20990101000000_case/migration.sql"
  OUT="$(cd "$WORK" && node "$GATE" 2>&1)"
  RC=$?
}

red() {
  [ "$RC" = 1 ] && ok "red: $1" || bad "should fail ($1): $OUT"
}
green() {
  [ "$RC" = 0 ] && ok "green: $1" || bad "should pass ($1): $OUT"
}

echo "check-destructive-migrations:"

case_sql <<'SQL'
-- AlterTable
ALTER TABLE "orders" ADD COLUMN "note" TEXT;
CREATE INDEX IF NOT EXISTS "orders_note_idx" ON "orders"("note");
SQL
green "additive migration"

case_sql <<'SQL'
-- AlterTable
ALTER TABLE "orders" DROP COLUMN "note";
SQL
red "DROP COLUMN"

case_sql <<'SQL'
ALTER TABLE "orders" DROP COLUMN IF EXISTS "note",
DROP COLUMN "other";
SQL
red "DROP COLUMN IF EXISTS across lines"

case_sql <<'SQL'
-- destructive-migration-approved: "note" unused since release #1290
ALTER TABLE "orders" DROP COLUMN "note";
SQL
green "DROP COLUMN with the marker"

case_sql <<'SQL'
-- destructive-migration-approved:
ALTER TABLE "orders" DROP COLUMN "note";
SQL
red "marker without a reason"

case_sql <<'SQL'
DROP TABLE "old_things";
SQL
red "DROP TABLE"

case_sql <<'SQL'
ALTER TABLE "orders" RENAME COLUMN "note" TO "remark";
SQL
red "RENAME COLUMN"

case_sql <<'SQL'
ALTER TYPE "Status" RENAME TO "Status_old";
CREATE TYPE "Status" AS ENUM ('A', 'B');
DROP TYPE "Status_old";
SQL
red "enum recreated (value removed)"

case_sql <<'SQL'
ALTER TABLE "payments" ALTER COLUMN "amount" SET DATA TYPE DECIMAL(14,2);
SQL
red "ALTER COLUMN ... TYPE"

case_sql <<'SQL'
DELETE FROM "service_settings" WHERE "key" = 'old';
SQL
red "DELETE FROM"

case_sql <<'SQL'
TRUNCATE "cache_rows";
SQL
red "TRUNCATE"

case_sql <<'SQL'
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'tmp') THEN
    DROP TABLE "tmp";
  END IF;
END $$;
SQL
red "DROP inside a DO block"

case_sql <<'SQL'
-- DropForeignKey
ALTER TABLE "orders" DROP CONSTRAINT "orders_depot_fkey";
ALTER TABLE "orders" ALTER COLUMN "note" DROP NOT NULL;
ALTER TABLE "orders" ALTER COLUMN "note" DROP DEFAULT;
ALTER TABLE "orders" RENAME CONSTRAINT "orders_pkey_old" TO "orders_pkey";
DROP INDEX IF EXISTS "orders_note_idx";
ALTER INDEX "a_idx" RENAME TO "b_idx";
SQL
green "constraint/default/index changes"

case_sql <<'SQL'
-- DropTable: a comment that says DROP TABLE is not a statement
ALTER TABLE "items" ADD COLUMN "type" TEXT;
ALTER TABLE "items" ALTER COLUMN "type" SET DEFAULT 'drop table';
SQL
green "column named type, DROP only in comment and string"

# Grandfathered names pass without the marker; the same SQL under any other name does not.
rm -rf "$WORK/services"
G="$WORK/services/order-service/prisma/migrations/0003_status_history_actor_text"
mkdir -p "$G"
echo 'ALTER TABLE "x" ALTER COLUMN "y" TYPE TEXT;' > "$G/migration.sql"
OUT="$(cd "$WORK" && node "$GATE" 2>&1)"
RC=$?
green "grandfathered migration"
mkdir -p "$WORK/services/order-service/prisma/migrations/0099_new"
echo 'ALTER TABLE "x" ALTER COLUMN "y" TYPE TEXT;' > "$WORK/services/order-service/prisma/migrations/0099_new/migration.sql"
OUT="$(cd "$WORK" && node "$GATE" 2>&1)"
RC=$?
red "new migration with an old-style name"

# The real tree is green.
OUT="$(node "$GATE" 2>&1)"
RC=$?
green "repository migrations"

if [ "$fails" -gt 0 ]; then
  echo "check-destructive-migrations.test: $fails failure(s)"
  exit 1
fi
echo "check-destructive-migrations.test: all passed"
