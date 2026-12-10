import { getTranslations } from "next-intl/server";
import { OrgRole } from "@sourcebot/db";
import { authenticatedPage } from "@/middleware/authenticatedPage";
import { getDeepSearchAdminData } from "@/features/deepSearch/admin/actions";
import { ServiceErrorException } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { DeepSearchSettingsTabs } from "./components/deepSearchSettingsTabs";

export default authenticatedPage(async () => {
    const t = await getTranslations('deepSearchSettings');
    const data = await getDeepSearchAdminData();
    if (isServiceError(data)) {
        throw new ServiceErrorException(data);
    }

    return (
        <div className="flex flex-col gap-6">
            <div>
                <h3 className="text-lg font-medium">{t('title')}</h3>
                <p className="text-sm text-muted-foreground">{t('description')}</p>
            </div>
            <DeepSearchSettingsTabs data={data} />
        </div>
    );
}, {
    minRole: OrgRole.OWNER,
    redirectTo: '/settings',
});
