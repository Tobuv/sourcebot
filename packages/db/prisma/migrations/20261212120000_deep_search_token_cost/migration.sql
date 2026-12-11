-- AlterTable
ALTER TABLE "DeepSearchQuestion" ADD COLUMN     "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "usageByModel" JSONB;

-- AlterTable
ALTER TABLE "DeepSearchUsageEvent" ADD COLUMN     "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "modelKey" TEXT;
