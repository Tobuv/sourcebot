'use client';

import { createContext, useCallback, useContext } from "react";
import { getArtifactPath } from "@/features/deepSearch/artifacts/types";

const ShareTokenContext = createContext<string | undefined>(undefined);

/** Makes artifact links work for viewers of a shared conversation. */
export const ArtifactLinkProvider = ({ shareToken, children }: { shareToken?: string, children: React.ReactNode }) => (
    <ShareTokenContext.Provider value={shareToken}>{children}</ShareTokenContext.Provider>
);

export const useArtifactPath = () => {
    const shareToken = useContext(ShareTokenContext);
    return useCallback((id: string, { download = false }: { download?: boolean } = {}) => {
        const path = getArtifactPath(id, shareToken);
        return download ? `${path}${path.includes('?') ? '&' : '?'}download=1` : path;
    }, [shareToken]);
};
