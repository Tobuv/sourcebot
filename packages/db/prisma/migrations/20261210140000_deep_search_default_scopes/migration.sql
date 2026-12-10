-- AlterTable
ALTER TABLE "User" DROP COLUMN "defaultSearchContextId",
ADD COLUMN     "deepSearchDefaultScopes" JSONB;
