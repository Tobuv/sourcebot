import { getTranslations } from "next-intl/server";
import { OrgRole } from "@sourcebot/db";
import { authenticatedPage } from "@/middleware/authenticatedPage";
import { getDeepSearchAdminData } from "@/features/deepSearch/admin/actions";
import { getDeepSearchGuidance } from "@/features/deepSearch/guidance/actions";
import { ServiceErrorException } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { DeepSearchSettingsTabs } from "./components/deepSearchSettingsTabs";
import { GuidanceSettings } from "./components/guidanceSettings";

export default authenticatedPage(async ({ role }) => {
    const t = await getTranslations('deepSearchSettings');
    const isOwner = role === OrgRole.OWNER;
    const [data, guidance] = await Promise.all([
        isOwner ? getDeepSearchAdminData() : Promise.resolve(undefined),
        getDeepSearchGuidance(),
    ]);
    if (isServiceError(data)) {
        throw new ServiceErrorException(data);
    }
    if (isServiceError(guidance)) {
        throw new ServiceErrorException(guidance);
    }

    return (
        <div className="flex flex-col gap-6">
            <div>
                <h3 className="text-lg font-medium">{t('title')}</h3>
                <p className="text-sm text-muted-foreground">{t(isOwner ? 'description' : 'memberDescription')}</p>
            </div>
            {/* Members only manage their personal guidance. */}
            {data ? <DeepSearchSettingsTabs data={data} guidance={guidance} /> : <GuidanceSettings data={guidance} />}
        </div>
    );
}, {
    minRole: OrgRole.MEMBER,
    redirectTo: '/settings',
});
