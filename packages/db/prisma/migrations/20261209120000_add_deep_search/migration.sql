-- CreateEnum
CREATE TYPE "DeepSearchQuestionState" AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'ERROR', 'CANCELED');

-- CreateEnum
CREATE TYPE "DeepSearchGuidanceScope" AS ENUM ('USER', 'WORKSPACE');

-- CreateEnum
CREATE TYPE "DeepSearchEntitlementWindow" AS ENUM ('HOUR', 'DAY', 'WEEK', 'MONTH');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "defaultSearchContextId" INTEGER;

-- CreateTable
CREATE TABLE "DeepSearchConversation" (
    "id" TEXT NOT NULL,
    "title" TEXT,
    "orgId" INTEGER NOT NULL,
    "createdById" TEXT,
    "searchScopes" JSONB NOT NULL DEFAULT '[]',
    "languageModelKey" TEXT,
    "shareToken" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeepSearchConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchConversationAccess" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeepSearchConversationAccess_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchQuestion" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "mentions" JSONB NOT NULL DEFAULT '[]',
    "state" "DeepSearchQuestionState" NOT NULL DEFAULT 'QUEUED',
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "retryAfter" TIMESTAMP(3),
    "answer" TEXT,
    "messages" JSONB NOT NULL DEFAULT '[]',
    "sources" JSONB NOT NULL DEFAULT '[]',
    "referencedRepoIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "stepCount" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "modelKey" TEXT,
    "source" TEXT NOT NULL DEFAULT 'web',
    "askedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "DeepSearchQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchArtifact" (
    "id" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeepSearchArtifact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchGuidance" (
    "id" TEXT NOT NULL,
    "orgId" INTEGER NOT NULL,
    "scope" "DeepSearchGuidanceScope" NOT NULL,
    "userId" TEXT,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeepSearchGuidance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchEntitlement" (
    "id" TEXT NOT NULL,
    "orgId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "limit" INTEGER NOT NULL,
    "window" "DeepSearchEntitlementWindow" NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeepSearchEntitlement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchEntitlementGrant" (
    "id" TEXT NOT NULL,
    "entitlementId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "usageResetAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeepSearchEntitlementGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchPermissionOverride" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "canRead" BOOLEAN,
    "canWrite" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeepSearchPermissionOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchConversation_shareToken_key" ON "DeepSearchConversation"("shareToken");

-- CreateIndex
CREATE INDEX "DeepSearchConversation_orgId_createdById_updatedAt_idx" ON "DeepSearchConversation"("orgId", "createdById", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchConversationAccess_conversationId_userId_key" ON "DeepSearchConversationAccess"("conversationId", "userId");

-- CreateIndex
CREATE INDEX "DeepSearchQuestion_askedById_createdAt_idx" ON "DeepSearchQuestion"("askedById", "createdAt");

-- CreateIndex
CREATE INDEX "DeepSearchQuestion_state_idx" ON "DeepSearchQuestion"("state");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchQuestion_conversationId_index_key" ON "DeepSearchQuestion"("conversationId", "index");

-- CreateIndex
CREATE INDEX "DeepSearchArtifact_questionId_idx" ON "DeepSearchArtifact"("questionId");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchGuidance_orgId_scope_userId_key" ON "DeepSearchGuidance"("orgId", "scope", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchEntitlement_orgId_name_key" ON "DeepSearchEntitlement"("orgId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchEntitlementGrant_userId_key" ON "DeepSearchEntitlementGrant"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchPermissionOverride_userId_key" ON "DeepSearchPermissionOverride"("userId");

-- AddForeignKey
ALTER TABLE "DeepSearchConversation" ADD CONSTRAINT "DeepSearchConversation_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchConversation" ADD CONSTRAINT "DeepSearchConversation_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchConversationAccess" ADD CONSTRAINT "DeepSearchConversationAccess_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "DeepSearchConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchConversationAccess" ADD CONSTRAINT "DeepSearchConversationAccess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchQuestion" ADD CONSTRAINT "DeepSearchQuestion_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "DeepSearchConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchArtifact" ADD CONSTRAINT "DeepSearchArtifact_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "DeepSearchQuestion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchGuidance" ADD CONSTRAINT "DeepSearchGuidance_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchGuidance" ADD CONSTRAINT "DeepSearchGuidance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchEntitlement" ADD CONSTRAINT "DeepSearchEntitlement_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchEntitlementGrant" ADD CONSTRAINT "DeepSearchEntitlementGrant_entitlementId_fkey" FOREIGN KEY ("entitlementId") REFERENCES "DeepSearchEntitlement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchEntitlementGrant" ADD CONSTRAINT "DeepSearchEntitlementGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchPermissionOverride" ADD CONSTRAINT "DeepSearchPermissionOverride_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

