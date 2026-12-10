-- CreateTable
CREATE TABLE "DeepSearchUsageEvent" (
    "id" TEXT NOT NULL,
    "orgId" INTEGER NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeepSearchUsageEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeepSearchSlackThread" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "threadTs" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeepSearchSlackThread_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeepSearchUsageEvent_userId_createdAt_idx" ON "DeepSearchUsageEvent"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "DeepSearchSlackThread_conversationId_idx" ON "DeepSearchSlackThread"("conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchSlackThread_teamId_channelId_threadTs_key" ON "DeepSearchSlackThread"("teamId", "channelId", "threadTs");

-- AddForeignKey
ALTER TABLE "DeepSearchUsageEvent" ADD CONSTRAINT "DeepSearchUsageEvent_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchUsageEvent" ADD CONSTRAINT "DeepSearchUsageEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchSlackThread" ADD CONSTRAINT "DeepSearchSlackThread_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "DeepSearchConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

