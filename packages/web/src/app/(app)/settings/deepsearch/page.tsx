import { getTranslations } from "next-intl/server";
import { OrgRole } from "@sourcebot/db";
import { authenticatedPage } from "@/middleware/authenticatedPage";
import { getDeepSearchAdminData } from "@/features/deepSearch/admin/actions";
import { getDeepSearchGuidance } from "@/features/deepSearch/guidance/actions";
import { getDeepSearchDefaultScopes } from "@/features/deepSearch/preferences/actions";
import { getRepos, getSearchContexts } from "@/actions";
import { ServiceErrorException } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { DeepSearchSettingsTabs } from "./components/deepSearchSettingsTabs";
import { GuidanceSettings } from "./components/guidanceSettings";
import { PreferencesSettings } from "./components/preferencesSettings";

export default authenticatedPage(async ({ role }) => {
    const t = await getTranslations('deepSearchSettings');
    const isOwner = role === OrgRole.OWNER;
    const [data, guidance, defaultScopes, repos, searchContexts] = await Promise.all([
        isOwner ? getDeepSearchAdminData() : Promise.resolve(undefined),
        getDeepSearchGuidance(),
        getDeepSearchDefaultScopes(),
        getRepos(),
        getSearchContexts(),
    ]);
    if (isServiceError(data)) {
        throw new ServiceErrorException(data);
    }
    if (isServiceError(guidance)) {
        throw new ServiceErrorException(guidance);
    }
    if (isServiceError(defaultScopes)) {
        throw new ServiceErrorException(defaultScopes);
    }
    if (isServiceError(repos)) {
        throw new ServiceErrorException(repos);
    }
    if (isServiceError(searchContexts)) {
        throw new ServiceErrorException(searchContexts);
    }
    const preferences = {
        defaultScopes,
        repos: repos.filter((repo) => repo.indexedAt !== undefined),
        searchContexts,
    };

    return (
        <div className="flex flex-col gap-6">
            <div>
                <h3 className="text-lg font-medium">{t('title')}</h3>
                <p className="text-sm text-muted-foreground">{t(isOwner ? 'description' : 'memberDescription')}</p>
            </div>
            {/* Members only manage their personal preferences and guidance. */}
            {data ? (
                <DeepSearchSettingsTabs data={data} guidance={guidance} preferences={preferences} />
            ) : (
                <div className="flex flex-col gap-8">
                    <PreferencesSettings data={preferences} />
                    <GuidanceSettings data={guidance} />
                </div>
            )}
        </div>
    );
}, {
    minRole: OrgRole.MEMBER,
    redirectTo: '/settings',
});
