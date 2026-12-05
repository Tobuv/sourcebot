-- CreateEnum
CREATE TYPE "SweepStatus" AS ENUM ('DRAFT', 'RUNNING', 'REVIEW', 'ACCEPTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SweepRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SweepRunRepoStatus" AS ENUM ('PENDING', 'SNAPSHOTTING', 'RUNNING', 'DONE', 'ERROR', 'SKIPPED');

-- CreateEnum
CREATE TYPE "SweepFileStatus" AS ENUM ('PROCESSED', 'SKIPPED', 'ERROR');

-- CreateTable
CREATE TABLE "Sweep" (
    "id" TEXT NOT NULL,
    "orgId" INTEGER NOT NULL,
    "createdById" TEXT NOT NULL,
    "chatId" TEXT,
    "title" TEXT NOT NULL,
    "status" "SweepStatus" NOT NULL DEFAULT 'DRAFT',
    "acceptedRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Sweep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SweepPlanVersion" (
    "id" TEXT NOT NULL,
    "sweepId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "plan" JSONB NOT NULL,
    "planHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SweepPlanVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SweepRun" (
    "id" TEXT NOT NULL,
    "sweepId" TEXT NOT NULL,
    "planVersion" INTEGER NOT NULL,
    "confirmedPlanHash" TEXT NOT NULL,
    "confirmedById" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL,
    "status" "SweepRunStatus" NOT NULL DEFAULT 'QUEUED',
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "repoIds" INTEGER[],
    "executorVersions" JSONB,
    "stats" JSONB,
    "error" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SweepRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SweepRunRepo" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "repoId" INTEGER NOT NULL,
    "repoName" TEXT NOT NULL,
    "commit" TEXT,
    "status" "SweepRunRepoStatus" NOT NULL DEFAULT 'PENDING',
    "gapReason" TEXT,
    "filesTotal" INTEGER NOT NULL DEFAULT 0,
    "filesInScope" INTEGER NOT NULL DEFAULT 0,
    "processed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "errors" INTEGER NOT NULL DEFAULT 0,
    "countMismatch" INTEGER NOT NULL DEFAULT 0,
    "zeroRecords" INTEGER NOT NULL DEFAULT 0,
    "records" INTEGER NOT NULL DEFAULT 0,
    "outOfScopeCandidates" INTEGER NOT NULL DEFAULT 0,
    "unexplainedCandidates" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "SweepRunRepo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SweepFile" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "repoId" INTEGER NOT NULL,
    "path" TEXT NOT NULL,
    "blobId" TEXT,
    "size" INTEGER,
    "status" "SweepFileStatus" NOT NULL,
    "reason" TEXT,
    "message" TEXT,
    "expectedCount" INTEGER,
    "actualCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "SweepFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SweepRecord" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "repoId" INTEGER NOT NULL,
    "repoName" TEXT NOT NULL,
    "commit" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "lineStart" INTEGER NOT NULL,
    "lineEnd" INTEGER NOT NULL,
    "raw" TEXT,
    "data" JSONB NOT NULL,
    "dataHash" TEXT NOT NULL,

    CONSTRAINT "SweepRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SweepScopeCandidate" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "repoId" INTEGER NOT NULL,
    "path" TEXT NOT NULL,
    "inScope" BOOLEAN NOT NULL,
    "explainedBy" TEXT,

    CONSTRAINT "SweepScopeCandidate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SweepDerived" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "rowNo" INTEGER NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "SweepDerived_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Sweep_orgId_createdById_idx" ON "Sweep"("orgId", "createdById");

-- CreateIndex
CREATE INDEX "Sweep_chatId_idx" ON "Sweep"("chatId");

-- CreateIndex
CREATE UNIQUE INDEX "SweepPlanVersion_sweepId_version_key" ON "SweepPlanVersion"("sweepId", "version");

-- CreateIndex
CREATE INDEX "SweepRun_sweepId_idx" ON "SweepRun"("sweepId");

-- CreateIndex
CREATE UNIQUE INDEX "SweepRunRepo_runId_repoId_key" ON "SweepRunRepo"("runId", "repoId");

-- CreateIndex
CREATE INDEX "SweepFile_runId_status_idx" ON "SweepFile"("runId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SweepFile_runId_stage_repoId_path_key" ON "SweepFile"("runId", "stage", "repoId", "path");

-- CreateIndex
CREATE INDEX "SweepRecord_runId_stage_idx" ON "SweepRecord"("runId", "stage");

-- CreateIndex
CREATE INDEX "SweepRecord_runId_repoId_idx" ON "SweepRecord"("runId", "repoId");

-- CreateIndex
CREATE INDEX "SweepScopeCandidate_runId_inScope_idx" ON "SweepScopeCandidate"("runId", "inScope");

-- CreateIndex
CREATE INDEX "SweepDerived_runId_name_rowNo_idx" ON "SweepDerived"("runId", "name", "rowNo");

-- AddForeignKey
ALTER TABLE "Sweep" ADD CONSTRAINT "Sweep_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sweep" ADD CONSTRAINT "Sweep_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sweep" ADD CONSTRAINT "Sweep_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Chat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SweepPlanVersion" ADD CONSTRAINT "SweepPlanVersion_sweepId_fkey" FOREIGN KEY ("sweepId") REFERENCES "Sweep"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SweepRun" ADD CONSTRAINT "SweepRun_sweepId_fkey" FOREIGN KEY ("sweepId") REFERENCES "Sweep"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SweepRunRepo" ADD CONSTRAINT "SweepRunRepo_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SweepRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SweepFile" ADD CONSTRAINT "SweepFile_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SweepRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SweepRecord" ADD CONSTRAINT "SweepRecord_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SweepRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SweepScopeCandidate" ADD CONSTRAINT "SweepScopeCandidate_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SweepRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SweepDerived" ADD CONSTRAINT "SweepDerived_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SweepRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
