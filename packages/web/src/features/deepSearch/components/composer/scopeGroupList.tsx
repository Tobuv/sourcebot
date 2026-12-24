'use client';

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MAX_SCOPE_GROUP_NAME_LENGTH, type ScopeGroup } from "@/features/deepSearch/preferences/scopeGroups";
import { FolderHeartIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { isScopeIn } from "./searchScopeFilter";
import { SelectionBox, type SelectionState, toAriaChecked } from "./selectionBox";

interface ScopeGroupNameFormProps {
    initialName: string;
    /** Names of other groups. */
    takenNames: string[];
    /** Whether a taken name replaces that group; otherwise it can't be submitted. */
    canReplace?: boolean;
    isPending: boolean;
    onSubmit: (name: string) => void;
    onCancel: () => void;
}

export const ScopeGroupNameForm = ({ initialName, takenNames, canReplace = false, isPending, onSubmit, onCancel }: ScopeGroupNameFormProps) => {
    const t = useTranslations('chatBox');
    const [name, setName] = useState(initialName);
    const trimmedName = name.trim();
    const isTaken = takenNames.includes(trimmedName);

    return (
        <form
            className="flex w-full items-center gap-1"
            onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (trimmedName && !isPending && (canReplace || !isTaken)) {
                    onSubmit(trimmedName);
                }
            }}
            onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    onCancel();
                }
            }}
        >
            <Input
                autoFocus
                aria-label={t('scopeGroupName')}
                placeholder={t('scopeGroupName')}
                value={name}
                maxLength={MAX_SCOPE_GROUP_NAME_LENGTH}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setName(event.target.value)}
                className="h-7 min-w-0 flex-1 px-2 text-sm"
            />
            <Button type="submit" size="sm" className="h-7" disabled={!trimmedName || isPending || (isTaken && !canReplace)}>
                {t(!isTaken ? 'saveScopeGroup' : canReplace ? 'replaceScopeGroup' : 'scopeGroupNameTaken')}
            </Button>
            <Button type="button" variant="ghost" size="sm" className="h-7" onClick={onCancel}>
                {t('cancelScopeGroup')}
            </Button>
        </form>
    );
};

interface ScopeGroupListProps {
    /** The groups to list. */
    groups: ScopeGroup[];
    /** The names of all groups, including those not listed. */
    groupNames: string[];
    selectedKeys: Set<string>;
    isPending: boolean;
    editing?: EditingScopeGroup;
    onEditingChange: (editing?: EditingScopeGroup) => void;
    onToggle: (group: ScopeGroup) => void;
    onRename: (id: string, name: string) => Promise<boolean>;
    onRemove: (id: string) => Promise<boolean>;
}

export type EditingScopeGroup = { id: string, action: 'rename' | 'remove' };

const getSelectionState = (group: ScopeGroup, selectedKeys: Set<string>): SelectionState => {
    const count = group.scopes.filter((scope) => isScopeIn(selectedKeys, scope)).length;
    return count === 0 ? 'none' : count === group.scopes.length ? 'all' : 'some';
};

export const ScopeGroupList = ({ groups, groupNames, selectedKeys, isPending, editing, onEditingChange, onToggle, onRename, onRemove }: ScopeGroupListProps) => {
    const t = useTranslations('chatBox');

    return (
        <div role="group" aria-label={t('scopeGroups')} className="border-b p-1">
            <p className="px-2 py-1 text-xs text-muted-foreground">{t('scopeGroups')}</p>
            <div className="max-h-[148px] overflow-auto">
                {groups.map((group) => {
                    if (editing?.id === group.id) {
                        return (
                            <div key={group.id} className="flex h-9 items-center gap-1 px-2">
                                {editing.action === 'rename' ? (
                                    <ScopeGroupNameForm
                                        initialName={group.name}
                                        takenNames={groupNames.filter((name) => name !== group.name)}
                                        isPending={isPending}
                                        onSubmit={async (name) => {
                                            if (name === group.name || await onRename(group.id, name)) {
                                                onEditingChange(undefined);
                                            }
                                        }}
                                        onCancel={() => onEditingChange(undefined)}
                                    />
                                ) : (
                                    <>
                                        <span className="min-w-0 flex-1 truncate text-sm">{t('confirmRemoveScopeGroup', { name: group.name })}</span>
                                        <Button
                                            autoFocus
                                            variant="destructive"
                                            size="sm"
                                            className="h-7"
                                            disabled={isPending}
                                            onClick={async () => {
                                                if (await onRemove(group.id)) {
                                                    onEditingChange(undefined);
                                                }
                                            }}
                                        >
                                            {t('removeScopeGroup')}
                                        </Button>
                                        <Button variant="ghost" size="sm" className="h-7" onClick={() => onEditingChange(undefined)}>
                                            {t('cancelScopeGroup')}
                                        </Button>
                                    </>
                                )}
                            </div>
                        );
                    }

                    const state = getSelectionState(group, selectedKeys);
                    return (
                        <div key={group.id} className="flex h-9 items-center rounded-sm pr-1 hover:bg-accent focus-within:bg-accent">
                            <button
                                type="button"
                                role="checkbox"
                                aria-checked={toAriaChecked(state)}
                                aria-label={group.name}
                                disabled={group.scopes.length === 0}
                                onClick={() => onToggle(group)}
                                className="flex h-full min-w-0 flex-1 items-center px-2 text-left text-sm focus-visible:outline-none disabled:opacity-50"
                            >
                                <SelectionBox state={state} />
                                <FolderHeartIcon className="mr-2 h-4 w-4 flex-shrink-0 text-muted-foreground" />
                                <span className="truncate font-medium" title={group.name}>{group.name}</span>
                                <span className="ml-2 flex-shrink-0 text-xs text-muted-foreground">
                                    {t(group.scopes.every((scope) => scope.type === 'repo') ? 'scopeGroupCount' : 'scopeGroupItemCount', { count: group.scopes.length })}
                                    {group.missingCount > 0 && ` · ${t('scopeGroupMissing', { count: group.missingCount })}`}
                                </span>
                            </button>
                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 flex-shrink-0 text-muted-foreground"
                                aria-label={t('renameScopeGroup', { name: group.name })}
                                title={t('renameScopeGroup', { name: group.name })}
                                onClick={() => onEditingChange({ id: group.id, action: 'rename' })}
                            >
                                <PencilIcon className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 flex-shrink-0 text-muted-foreground"
                                aria-label={t('confirmRemoveScopeGroup', { name: group.name })}
                                title={t('removeScopeGroup')}
                                onClick={() => onEditingChange({ id: group.id, action: 'remove' })}
                            >
                                <Trash2Icon className="h-3.5 w-3.5" />
                            </Button>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};
