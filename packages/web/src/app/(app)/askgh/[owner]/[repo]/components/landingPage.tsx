'use client';

import Image from 'next/image';
import { useMemo, useState } from "react";
import { LoginModal } from "@/app/components/loginModal";
import { NewConversation } from "@/features/deepSearch/components/newConversation";
import { LanguageModelInfo, RepoSearchScope } from "@/features/deepSearch/message/types";
import type { IdentityProviderMetadata } from "@/lib/identityProviders";
import { getRepoImageSrc } from '@/lib/utils';

interface LandingPageProps {
    languageModels: LanguageModelInfo[];
    repoName: string;
    repoDisplayName?: string;
    imageUrl?: string | null;
    repoId: number;
    isAuthenticated: boolean;
    /** Whether the signed-in viewer may start Deep Searches. */
    canWrite: boolean;
    /** Sign-in options shown to anonymous visitors when they ask a question. */
    loginProviders: IdentityProviderMetadata[];
}

export const LandingPage = ({
    languageModels,
    repoName,
    repoDisplayName,
    imageUrl,
    repoId,
    isAuthenticated,
    canWrite,
    loginProviders,
}: LandingPageProps) => {
    const [isLoginOpen, setIsLoginOpen] = useState(false);

    const searchScopes = useMemo(() => [
        {
            type: 'repo',
            name: repoDisplayName ?? repoName,
            value: repoName,
            codeHostType: 'github' as const,
        } satisfies RepoSearchScope,
    ], [repoDisplayName, repoName]);

    const imageSrc = imageUrl ? getRepoImageSrc(imageUrl, repoId) : undefined;
    const displayName = repoDisplayName ?? repoName;

    return (
        <div className="min-h-screen flex flex-col items-center justify-center p-4">
            <div className="flex flex-col items-center gap-8 w-full max-w-[800px]">
                <div className="flex items-center gap-4">
                    {imageSrc && (
                        <Image
                            src={imageSrc}
                            alt={`${displayName} avatar`}
                            width={32}
                            height={32}
                            className="rounded-lg"
                            unoptimized={imageSrc.startsWith('/api/')}
                        />
                    )}
                    <h1 className="text-2xl font-bold">{displayName}</h1>
                </div>

                <NewConversation
                    languageModels={languageModels}
                    repos={[]}
                    searchContexts={[]}
                    // Anonymous visitors can type a question; asking it prompts them to sign in.
                    canWrite={isAuthenticated ? canWrite : true}
                    fixedSearchScopes={searchScopes}
                    onSignInRequired={isAuthenticated ? undefined : () => setIsLoginOpen(true)}
                />
            </div>

            <LoginModal
                isOpen={isLoginOpen}
                onOpenChange={setIsLoginOpen}
                providers={loginProviders}
                callbackUrl={typeof window !== 'undefined' ? window.location.href : ''}
            />
        </div>
    )
}
