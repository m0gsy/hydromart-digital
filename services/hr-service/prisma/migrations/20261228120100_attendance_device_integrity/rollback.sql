-- Rollback for 20261228120100_attendance_device_integrity: drops the recorded verdicts. Nothing else reads them.
ALTER TABLE "attendance" DROP COLUMN IF EXISTS "checkOutIntegrity";
ALTER TABLE "attendance" DROP COLUMN IF EXISTS "checkInIntegrity";
