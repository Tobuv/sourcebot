'use client';

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useState } from "react";
import { useToast } from "@/components/hooks/use-toast";
import type { SearchScope } from "@/features/deepSearch/message/types";
import {
    deleteDeepSearchScopeGroup,
    getDeepSearchScopeGroups,
    renameDeepSearchScopeGroup,
    saveDeepSearchScopeGroup,
} from "@/features/deepSearch/preferences/scopeGroupActions";
import type { ScopeGroup } from "@/features/deepSearch/preferences/scopeGroups";
import type { ServiceError } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";

const QUERY_KEY = ['deepSearchScopeGroups'];
const NO_GROUPS: ScopeGroup[] = [];

/** The viewer's saved repository groups. Not available to anonymous viewers. */
export const useScopeGroups = () => {
    const t = useTranslations('chatBox');
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const [isPending, setIsPending] = useState(false);
    const { data } = useQuery({
        queryKey: QUERY_KEY,
        queryFn: async (): Promise<ScopeGroup[] | null> => {
            const result = await getDeepSearchScopeGroups();
            return isServiceError(result) ? null : result;
        },
        staleTime: 60 * 1000,
        retry: false,
    });

    /** Runs a change and reloads the groups. Resolves to whether it succeeded. */
    const run = useCallback(async (action: () => Promise<unknown | ServiceError>): Promise<boolean> => {
        setIsPending(true);
        try {
            const result = await action();
            if (isServiceError(result)) {
                throw new Error(result.message);
            }
            return true;
        } catch (error) {
            toast({
                description: t('scopeGroupFailed', { reason: error instanceof Error ? error.message : String(error) }),
                variant: 'destructive',
            });
            return false;
        } finally {
            // Also after a failure: the groups may have changed in another tab.
            await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
            setIsPending(false);
        }
    }, [queryClient, t, toast]);

    return {
        groups: data ?? NO_GROUPS,
        isAvailable: !!data,
        isPending,
        save: useCallback((name: string, scopes: SearchScope[], overwrite: boolean) => run(() => saveDeepSearchScopeGroup({ name, scopes, overwrite })), [run]),
        rename: useCallback((id: string, name: string) => run(() => renameDeepSearchScopeGroup(id, name)), [run]),
        remove: useCallback((id: string) => run(() => deleteDeepSearchScopeGroup(id)), [run]),
    };
};
