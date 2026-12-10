-- AlterTable
ALTER TABLE "DeepSearchConversation" ADD COLUMN "legacyChatId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchConversation_legacyChatId_key" ON "DeepSearchConversation"("legacyChatId");
