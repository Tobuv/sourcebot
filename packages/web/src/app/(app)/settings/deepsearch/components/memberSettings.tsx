'use client';

import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { RotateCcwIcon, SearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/userAvatar";
import {
    AdminEntitlement,
    AdminMember,
    assignDeepSearchEntitlement,
    resetDeepSearchUsage,
    setDeepSearchPermissionOverride,
} from "@/features/deepSearch/admin/actions";
import { getIntlLocale } from "@/i18n/dateLocale";
import { cn } from "@/lib/utils";
import { useAdminAction } from "./useAdminAction";

type AccessLevel = 'default' | 'deep' | 'write' | 'read' | 'none';

const DEFAULT_QUOTA = '__default__';

const toOverride = (level: AccessLevel) => {
    switch (level) {
        case 'default': return { canRead: null, canWrite: null, canDeep: null };
        case 'deep': return { canRead: true, canWrite: true, canDeep: true };
        case 'write': return { canRead: true, canWrite: true, canDeep: false };
        case 'read': return { canRead: true, canWrite: false, canDeep: false };
        case 'none': return { canRead: false, canWrite: false, canDeep: false };
    }
};

const toLevel = (permissions: { read: boolean, write: boolean, deep: boolean }): Exclude<AccessLevel, 'default'> =>
    permissions.deep ? 'deep' : permissions.write ? 'write' : permissions.read ? 'read' : 'none';

const MemberRow = ({ member, entitlements, defaultEntitlement }: {
    member: AdminMember;
    entitlements: AdminEntitlement[];
    defaultEntitlement?: AdminEntitlement;
}) => {
    const t = useTranslations('deepSearchSettings');
    const locale = getIntlLocale(useLocale());
    const { run, isPending } = useAdminAction();

    const accessLevel: AccessLevel = member.override ? toLevel(member.effective) : 'default';
    const usage = member.usage;
    const isExhausted = !!usage && usage.used >= usage.limit;
    const numberFormat = new Intl.NumberFormat(locale, { notation: 'compact' });
    const dateFormat = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

    return (
        <TableRow>
            <TableCell>
                <div className="flex flex-row items-center gap-2 min-w-0">
                    <UserAvatar email={member.email} imageUrl={member.image} className="h-7 w-7 flex-shrink-0" />
                    <div className="flex flex-col min-w-0">
                        <span className="text-sm font-medium truncate">{member.name ?? member.email}</span>
                        <span className="text-xs text-muted-foreground truncate">{t(`roleName.${member.role}`)}</span>
                    </div>
                </div>
            </TableCell>
            <TableCell>
                <Select
                    value={accessLevel}
                    disabled={isPending}
                    onValueChange={(value) => run(() => setDeepSearchPermissionOverride({ userId: member.userId, ...toOverride(value as AccessLevel) }))}
                >
                    <SelectTrigger className="h-8 w-[190px]"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="default">
                            {t('accessDefault', { level: t(`access.${toLevel(member.roleDefault)}`) })}
                        </SelectItem>
                        <SelectItem value="deep">{t('access.deep')}</SelectItem>
                        <SelectItem value="write">{t('access.write')}</SelectItem>
                        <SelectItem value="read">{t('access.read')}</SelectItem>
                        <SelectItem value="none">{t('access.none')}</SelectItem>
                    </SelectContent>
                </Select>
            </TableCell>
            <TableCell>
                <Select
                    value={member.assignedEntitlementId ?? DEFAULT_QUOTA}
                    disabled={isPending || !member.effective.write}
                    onValueChange={(value) => run(() => assignDeepSearchEntitlement(member.userId, value === DEFAULT_QUOTA ? null : value))}
                >
                    <SelectTrigger className="h-8 w-[160px]"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value={DEFAULT_QUOTA}>
                            {defaultEntitlement ? t('quotaDefaultOption', { name: defaultEntitlement.name }) : t('quotaUnlimited')}
                        </SelectItem>
                        {entitlements.map((entitlement) => (
                            <SelectItem key={entitlement.id} value={entitlement.id}>{entitlement.name}</SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </TableCell>
            <TableCell>
                {!member.effective.write ? (
                    <span className="text-xs text-muted-foreground">—</span>
                ) : usage ? (
                    <div className="flex flex-col">
                        <span className={cn("text-sm", isExhausted && "text-destructive font-medium")}>
                            {t('usageValue', { used: usage.used, limit: usage.limit, window: t(`windowPer.${usage.window}`) })}
                        </span>
                        {usage.resetsAt && usage.used > 0 && (
                            <span className="text-xs text-muted-foreground">{t('usageFreesUp', { date: dateFormat.format(new Date(usage.resetsAt)) })}</span>
                        )}
                    </div>
                ) : (
                    <span className="text-sm text-muted-foreground">{t('quotaUnlimited')}</span>
                )}
            </TableCell>
            <TableCell className="text-sm text-muted-foreground whitespace-nowrap">
                {t('recentStats', { questions: member.recentQuestions, tokens: numberFormat.format(member.recentTokens) })}
            </TableCell>
            <TableCell className="text-right">
                <Tooltip>
                    <TooltipTrigger asChild>
                        <span>
                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                disabled={isPending || !usage || usage.used === 0}
                                onClick={() => run(() => resetDeepSearchUsage(member.userId), t('usageResetDone', { name: member.name ?? member.email ?? '' }))}
                                aria-label={t('resetUsage')}
                            >
                                <RotateCcwIcon className="h-4 w-4" />
                            </Button>
                        </span>
                    </TooltipTrigger>
                    <TooltipContent>{t('resetUsageHint')}</TooltipContent>
                </Tooltip>
            </TableCell>
        </TableRow>
    );
};

export const MemberSettings = ({ members, entitlements }: { members: AdminMember[], entitlements: AdminEntitlement[] }) => {
    const t = useTranslations('deepSearchSettings');
    const [query, setQuery] = useState('');
    const defaultEntitlement = entitlements.find((entitlement) => entitlement.isDefault);

    const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return needle
            ? members.filter((member) => `${member.name ?? ''} ${member.email ?? ''}`.toLowerCase().includes(needle))
            : members;
    }, [members, query]);

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-row items-end justify-between gap-4">
                <div className="flex flex-col gap-1">
                    <h4 className="font-medium text-sm">{t('membersTitle')}</h4>
                    <p className="text-sm text-muted-foreground">{t('membersDescription')}</p>
                </div>
                <div className="relative w-[240px] flex-shrink-0">
                    <SearchIcon className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input className="pl-8 h-9" placeholder={t('searchMembers')} value={query} onChange={(event) => setQuery(event.target.value)} />
                </div>
            </div>
            <div className="rounded-lg border">
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>{t('member')}</TableHead>
                            <TableHead>{t('accessColumn')}</TableHead>
                            <TableHead>{t('quotaColumn')}</TableHead>
                            <TableHead>{t('usageColumn')}</TableHead>
                            <TableHead>{t('recentColumn')}</TableHead>
                            <TableHead className="w-12" />
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {filtered.map((member) => (
                            <MemberRow key={member.userId} member={member} entitlements={entitlements} defaultEntitlement={defaultEntitlement} />
                        ))}
                        {filtered.length === 0 && (
                            <TableRow>
                                <TableCell colSpan={6} className="text-center text-sm text-muted-foreground py-6">{t('noMembers')}</TableCell>
                            </TableRow>
                        )}
                    </TableBody>
                </Table>
            </div>
        </div>
    );
};
