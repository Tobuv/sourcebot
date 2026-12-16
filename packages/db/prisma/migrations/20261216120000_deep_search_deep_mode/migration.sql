-- CreateEnum
CREATE TYPE "DeepSearchQuestionMode" AS ENUM ('STANDARD', 'DEEP');

-- CreateEnum
CREATE TYPE "DeepSearchFanoutBatchState" AS ENUM ('PILOT', 'AWAITING_APPROVAL', 'RUNNING', 'COMPLETED', 'DECLINED', 'CANCELED');

-- CreateEnum
CREATE TYPE "DeepSearchFanoutItemState" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED', 'SKIPPED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "DeepSearchQuestionState" ADD VALUE 'WAITING';
ALTER TYPE "DeepSearchQuestionState" ADD VALUE 'AWAITING_APPROVAL';

-- AlterTable
ALTER TABLE "DeepSearchGuidance" ADD COLUMN     "sourcePath" TEXT,
ADD COLUMN     "sourceRef" TEXT,
ADD COLUMN     "sourceRepo" TEXT;

-- AlterTable
ALTER TABLE "DeepSearchPermissionOverride" ADD COLUMN     "canDeep" BOOLEAN;

-- AlterTable
ALTER TABLE "DeepSearchQuestion" ADD COLUMN     "activeDurationMs" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "mode" "DeepSearchQuestionMode" NOT NULL DEFAULT 'STANDARD',
ADD COLUMN     "resumeCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "DeepSearchFanoutBatch" (
    "id" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "toolCallId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "spec" JSONB NOT NULL,
    "state" "DeepSearchFanoutBatchState" NOT NULL,
    "totalItems" INTEGER NOT NULL,
    "finishedItems" INTEGER NOT NULL DEFAULT 0,
    "failedItems" INTEGER NOT NULL DEFAULT 0,
    "pilotItems" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "usageByModel" JSONB,
    "decision" JSONB,
    "artifactIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "DeepSearchFanoutBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchFanoutItem" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "repo" TEXT,
    "input" JSONB NOT NULL,
    "state" "DeepSearchFanoutItemState" NOT NULL DEFAULT 'PENDING',
    "result" JSONB,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "stepCount" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "DeepSearchFanoutItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchFanoutBatch_questionId_toolCallId_key" ON "DeepSearchFanoutBatch"("questionId", "toolCallId");

-- CreateIndex
CREATE INDEX "DeepSearchFanoutItem_batchId_state_idx" ON "DeepSearchFanoutItem"("batchId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchFanoutItem_batchId_index_key" ON "DeepSearchFanoutItem"("batchId", "index");

-- AddForeignKey
ALTER TABLE "DeepSearchFanoutBatch" ADD CONSTRAINT "DeepSearchFanoutBatch_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "DeepSearchQuestion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchFanoutItem" ADD CONSTRAINT "DeepSearchFanoutItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "DeepSearchFanoutBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

