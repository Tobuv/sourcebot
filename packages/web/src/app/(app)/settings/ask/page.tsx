import { getAttachmentLimitsForOrg } from "@/features/chat/attachmentLimits.server";
import { authenticatedPage } from "@/middleware/authenticatedPage";
import { OrgRole } from "@sourcebot/db";
import { getTranslations } from "next-intl/server";
import { AttachmentLimitsSettings } from "./attachmentLimitsSettings";

export default authenticatedPage(async ({ org }) => {
    const t = await getTranslations('settings');
    return (
        <div className="flex flex-col gap-6">
            <div>
                <h3 className="text-lg font-medium">{t('ask.title')}</h3>
                <p className="text-sm text-muted-foreground">{t('ask.description')}</p>
            </div>
            <AttachmentLimitsSettings limits={getAttachmentLimitsForOrg(org)} />
        </div>
    );
}, {
    minRole: OrgRole.OWNER,
    redirectTo: '/settings',
});
