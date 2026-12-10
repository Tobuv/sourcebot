'use client';

import { ReactNode, useCallback, useState } from "react";
import { Descendant } from "slate";
import { Separator } from "@/components/ui/separator";
import { ChatBox } from "@/features/deepSearch/components/composer";
import { ChatBoxToolbar } from "@/features/deepSearch/components/composer/chatBoxToolbar";
import { NotConfiguredErrorBanner } from "@/features/deepSearch/components/composer/notConfiguredErrorBanner";
import { CustomSlateEditor } from "@/features/deepSearch/components/composer/customSlateEditor";
import type { CustomEditor, LanguageModelInfo, SearchScope } from "@/features/deepSearch/message/types";
import { getAllMentionElements, resetEditor, slateContentToString } from "@/features/deepSearch/message/utils";
import { RepositoryQuery, SearchContextQuery } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { Mention } from "../types";

export type ComposerSubmission = {
    question: string;
    mentions: Mention[];
};

interface DeepSearchComposerProps {
    languageModels: LanguageModelInfo[];
    repos: RepositoryQuery[];
    searchContexts: SearchContextQuery[];
    selectedSearchScopes: SearchScope[];
    onSelectedSearchScopesChange?: (scopes: SearchScope[]) => void;
    /** Show the scope and model selectors (new conversations only). */
    showToolbar?: boolean;
    /** Rendered at the right end of the toolbar. */
    toolbarEnd?: ReactNode;
    /** Returns whether the submission was accepted; the editor is cleared when it was. */
    onSubmit: (submission: ComposerSubmission) => Promise<boolean>;
    isSubmitting?: boolean;
    isResearching?: boolean;
    onCancel?: () => void;
    isDisabled?: boolean;
    suggestionsPlacement?: "top-start" | "bottom-start";
    className?: string;
}

const toMentions = (children: Descendant[]): Mention[] =>
    getAllMentionElements(children).flatMap(({ data }): Mention[] =>
        data.type === 'file'
            ? [{ type: 'file', repo: data.repo, path: data.path, revision: data.revision }]
            : []);

export const DeepSearchComposer = ({
    languageModels,
    repos,
    searchContexts,
    selectedSearchScopes,
    onSelectedSearchScopesChange,
    showToolbar = false,
    toolbarEnd,
    onSubmit,
    isSubmitting = false,
    isResearching = false,
    onCancel,
    isDisabled = false,
    suggestionsPlacement = "bottom-start",
    className,
}: DeepSearchComposerProps) => {
    const [isContextSelectorOpen, setIsContextSelectorOpen] = useState(false);
    const noModels = languageModels.length === 0;

    const handleSubmit = useCallback(async (children: Descendant[], editor: CustomEditor) => {
        const question = slateContentToString(children).trim();
        if (!question) {
            return;
        }
        const accepted = await onSubmit({ question, mentions: toMentions(children) });
        if (accepted) {
            resetEditor(editor);
        }
    }, [onSubmit]);

    return (
        <div className={cn("w-full", className)}>
            {noModels && <NotConfiguredErrorBanner className="mb-2" />}
            <div className="border rounded-md w-full shadow-sm">
                <CustomSlateEditor>
                    <ChatBox
                        onSubmit={handleSubmit}
                        className="min-h-[60px]"
                        preferredSuggestionsBoxPlacement={suggestionsPlacement}
                        isRedirecting={isSubmitting}
                        isGenerating={isResearching}
                        onStop={onCancel}
                        isDisabled={isDisabled || noModels}
                        languageModels={languageModels}
                        selectedSearchScopes={selectedSearchScopes}
                        searchContexts={searchContexts}
                    />
                    {showToolbar && (
                        <>
                            <Separator />
                            <div className="w-full flex flex-row items-center bg-accent rounded-b-md px-2">
                                <ChatBoxToolbar
                                    languageModels={languageModels}
                                    repos={repos}
                                    searchContexts={searchContexts}
                                    selectedSearchScopes={selectedSearchScopes}
                                    onSelectedSearchScopesChange={onSelectedSearchScopesChange ?? (() => { })}
                                    isContextSelectorOpen={isContextSelectorOpen}
                                    onContextSelectorOpenChanged={setIsContextSelectorOpen}
                                />
                                {toolbarEnd}
                            </div>
                        </>
                    )}
                </CustomSlateEditor>
            </div>
        </div>
    );
};
