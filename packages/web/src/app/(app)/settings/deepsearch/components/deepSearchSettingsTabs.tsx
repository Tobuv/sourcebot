'use client';

import { useTranslations } from "next-intl";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { DeepSearchAdminData } from "@/features/deepSearch/admin/actions";
import { GeneralSettings } from "./generalSettings";
import { MemberSettings } from "./memberSettings";
import { QuotaSettings } from "./quotaSettings";
import { UsageSettings } from "./usageSettings";
import { GuidanceSettings } from "./guidanceSettings";
import type { DeepSearchGuidanceData } from "@/features/deepSearch/guidance/actions";
import { DeepSearchPreferencesData, PreferencesSettings } from "./preferencesSettings";

export const DeepSearchSettingsTabs = ({ data, guidance, preferences }: { data: DeepSearchAdminData, guidance: DeepSearchGuidanceData, preferences: DeepSearchPreferencesData }) => {
    const t = useTranslations('deepSearchSettings');
    return (
        <Tabs defaultValue="general" className="w-full">
            <TabsList>
                <TabsTrigger value="general">{t('tabGeneral')}</TabsTrigger>
                <TabsTrigger value="quotas">{t('tabQuotas')}</TabsTrigger>
                <TabsTrigger value="members">{t('tabMembers')}</TabsTrigger>
                <TabsTrigger value="usage">{t('tabUsage')}</TabsTrigger>
                <TabsTrigger value="guidance">{t('tabGuidance')}</TabsTrigger>
                <TabsTrigger value="preferences">{t('tabPreferences')}</TabsTrigger>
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
            <TabsContent value="guidance" className="mt-6">
                <GuidanceSettings data={guidance} />
            </TabsContent>
            <TabsContent value="preferences" className="mt-6">
                <PreferencesSettings data={preferences} />
            </TabsContent>
        </Tabs>
    );
};
