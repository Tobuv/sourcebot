'use client';

import { useTranslations } from "next-intl";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { DeepSearchAdminData } from "@/features/deepSearch/admin/actions";
import { GeneralSettings } from "./generalSettings";
import { MemberSettings } from "./memberSettings";
import { QuotaSettings } from "./quotaSettings";
import { UsageSettings } from "./usageSettings";

export const DeepSearchSettingsTabs = ({ data }: { data: DeepSearchAdminData }) => {
    const t = useTranslations('deepSearchSettings');
    return (
        <Tabs defaultValue="general" className="w-full">
            <TabsList>
                <TabsTrigger value="general">{t('tabGeneral')}</TabsTrigger>
                <TabsTrigger value="quotas">{t('tabQuotas')}</TabsTrigger>
                <TabsTrigger value="members">{t('tabMembers')}</TabsTrigger>
                <TabsTrigger value="usage">{t('tabUsage')}</TabsTrigger>
            </TabsList>
            <TabsContent value="general" className="mt-6">
                <GeneralSettings settings={data.settings} />
            </TabsContent>
            <TabsContent value="quotas" className="mt-6">
                <QuotaSettings entitlements={data.entitlements} />
            </TabsContent>
            <TabsContent value="members" className="mt-6">
                <MemberSettings members={data.members} entitlements={data.entitlements} />
            </TabsContent>
            <TabsContent value="usage" className="mt-6">
                <UsageSettings />
            </TabsContent>
        </Tabs>
    );
};
