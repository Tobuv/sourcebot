import type { useTranslations } from "next-intl";
import { ErrorCode } from "@/lib/errorCodes";
import type { ServiceError } from "@/lib/serviceError";
import type { EntitlementUsage } from "../access";

/**
 * Describes why a Deep Search could not start, in the viewer's language.
 * Quota errors get a localized message (with when capacity frees up, if the
 * viewer's usage is known); other errors keep the server's message.
 */
export const getStartErrorReason = (
    t: ReturnType<typeof useTranslations<'deepSearch'>>,
    error: ServiceError,
    locale: string,
    usage?: EntitlementUsage,
) => {
    if (error.errorCode !== ErrorCode.DEEPSEARCH_ENTITLEMENT_EXCEEDED) {
        return error.message;
    }
    if (usage?.resetsAt) {
        const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(usage.resetsAt));
        return t('quotaExceededUntil', { date });
    }
    return t('quotaExceeded');
};
