-- DropForeignKey
ALTER TABLE "DeepSearchEntitlementGrant" DROP CONSTRAINT "DeepSearchEntitlementGrant_entitlementId_fkey";

-- AlterTable
ALTER TABLE "DeepSearchEntitlementGrant" ALTER COLUMN "entitlementId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "DeepSearchEntitlementGrant" ADD CONSTRAINT "DeepSearchEntitlementGrant_entitlementId_fkey" FOREIGN KEY ("entitlementId") REFERENCES "DeepSearchEntitlement"("id") ON DELETE SET NULL ON UPDATE CASCADE;
