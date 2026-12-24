-- CreateTable
CREATE TABLE "DeepSearchScopeGroup" (
    "id" TEXT NOT NULL,
    "orgId" INTEGER NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "scopes" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeepSearchScopeGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeepSearchScopeGroup_orgId_userId_name_key" ON "DeepSearchScopeGroup"("orgId", "userId", "name");

-- AddForeignKey
ALTER TABLE "DeepSearchScopeGroup" ADD CONSTRAINT "DeepSearchScopeGroup_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeepSearchScopeGroup" ADD CONSTRAINT "DeepSearchScopeGroup_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

