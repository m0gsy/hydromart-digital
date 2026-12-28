-- Rollback for 20261228120200_proof_device_integrity: drops the recorded verdicts. Nothing else reads them.
ALTER TABLE "proofs_of_delivery" DROP COLUMN IF EXISTS "deviceIntegrity";
