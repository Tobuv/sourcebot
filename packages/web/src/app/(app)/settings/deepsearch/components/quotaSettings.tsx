'use client';

import { useState } from "react";
import { useTranslations } from "next-intl";
import { DeepSearchEntitlementWindow } from "@sourcebot/db";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
    AdminEntitlement,
    createDeepSearchEntitlement,
    deleteDeepSearchEntitlement,
    updateDeepSearchEntitlement,
} from "@/features/deepSearch/admin/actions";
import { useAdminAction } from "./useAdminAction";

const WINDOWS: DeepSearchEntitlementWindow[] = ['HOUR', 'DAY', 'WEEK', 'MONTH'];

type Draft = { name: string; limit: string; window: DeepSearchEntitlementWindow; isDefault: boolean };

const QuotaDialog = ({ entitlement, isOpen, onOpenChange }: {
    /** The quota to edit; undefined to create one. */
    entitlement?: AdminEntitlement;
    isOpen: boolean;
    onOpenChange: (open: boolean) => void;
}) => {
    const t = useTranslations('deepSearchSettings');
    const { run, isPending } = useAdminAction();
    const [draft, setDraft] = useState<Draft>(() => entitlement
        ? { name: entitlement.name, limit: String(entitlement.limit), window: entitlement.window, isDefault: entitlement.isDefault }
        : { name: '', limit: '20', window: 'DAY', isDefault: false });

    const limit = Number(draft.limit);
    const isValid = draft.name.trim().length > 0 && Number.isInteger(limit) && limit >= 1;

    const onSave = async () => {
        const input = { name: draft.name.trim(), limit, window: draft.window, isDefault: draft.isDefault };
        const saved = entitlement
            ? await run(() => updateDeepSearchEntitlement(entitlement.id, input))
            : await run(() => createDeepSearchEntitlement(input));
        if (saved) {
            onOpenChange(false);
        }
    };

    return (
        <Dialog open={isOpen} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[440px]">
                <DialogHeader>
                    <DialogTitle>{entitlement ? t('editQuota') : t('createQuota')}</DialogTitle>
                </DialogHeader>
                <div className="flex flex-col gap-4">
                    <div className="flex flex-col gap-2">
                        <Label htmlFor="quota-name">{t('quotaName')}</Label>
                        <Input id="quota-name" value={draft.name} maxLength={64} placeholder={t('quotaNamePlaceholder')}
                            onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
                    </div>
                    <div className="flex flex-row gap-3">
                        <div className="flex flex-col gap-2 flex-1">
                            <Label htmlFor="quota-limit">{t('quotaLimit')}</Label>
                            <Input id="quota-limit" type="number" min={1} value={draft.limit}
                                onChange={(event) => setDraft({ ...draft, limit: event.target.value })} />
                        </div>
                        <div className="flex flex-col gap-2 flex-1">
                            <Label>{t('quotaWindow')}</Label>
                            <Select value={draft.window} onValueChange={(value) => setDraft({ ...draft, window: value as DeepSearchEntitlementWindow })}>
                                <SelectTrigger aria-label={t('quotaWindow')}><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    {WINDOWS.map((window) => (
                                        <SelectItem key={window} value={window}>{t(`window.${window}`)}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                    <div className="flex flex-row items-start gap-2">
                        <Checkbox id="quota-default" checked={draft.isDefault}
                            onCheckedChange={(checked) => setDraft({ ...draft, isDefault: checked === true })} />
                        <div className="flex flex-col gap-1">
                            <Label htmlFor="quota-default">{t('quotaIsDefault')}</Label>
                            <p className="text-xs text-muted-foreground">{t('quotaIsDefaultHint')}</p>
                        </div>
                    </div>
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)}>{t('cancel')}</Button>
                    <Button onClick={onSave} disabled={!isValid || isPending}>{t('save')}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export const QuotaSettings = ({ entitlements }: { entitlements: AdminEntitlement[] }) => {
    const t = useTranslations('deepSearchSettings');
    const { run, isPending } = useAdminAction();
    // `key` re-mounts the dialog so its draft starts from the selected quota.
    const [dialog, setDialog] = useState<{ key: number, entitlement?: AdminEntitlement } | undefined>(undefined);
    const [toDelete, setToDelete] = useState<AdminEntitlement | undefined>(undefined);
    const hasDefault = entitlements.some((entitlement) => entitlement.isDefault);

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-row items-start justify-between gap-4">
                <div className="flex flex-col gap-1">
                    <h4 className="font-medium text-sm">{t('quotasTitle')}</h4>
                    <p className="text-sm text-muted-foreground">{t('quotasDescription')}</p>
                </div>
                <Button size="sm" className="gap-1 flex-shrink-0" onClick={() => setDialog({ key: Date.now() })}>
                    <PlusIcon className="h-4 w-4" />{t('createQuota')}
                </Button>
            </div>

            {!hasDefault && (
                <p className="text-sm text-muted-foreground border rounded-md p-3 bg-muted/50">{t('noDefaultQuota')}</p>
            )}

            {entitlements.length > 0 && (
                <div className="rounded-lg border">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>{t('quotaName')}</TableHead>
                                <TableHead>{t('quotaLimitColumn')}</TableHead>
                                <TableHead>{t('quotaAssigned')}</TableHead>
                                <TableHead className="w-24" />
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {entitlements.map((entitlement) => (
                                <TableRow key={entitlement.id}>
                                    <TableCell className="font-medium">
                                        <span className="mr-2">{entitlement.name}</span>
                                        {entitlement.isDefault && <Badge variant="secondary">{t('defaultBadge')}</Badge>}
                                    </TableCell>
                                    <TableCell>{t('quotaLimitValue', { limit: entitlement.limit, window: t(`windowPer.${entitlement.window}`) })}</TableCell>
                                    <TableCell>{entitlement.assignedCount}</TableCell>
                                    <TableCell className="text-right">
                                        <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('editQuota')}
                                            onClick={() => setDialog({ key: Date.now(), entitlement })}>
                                            <PencilIcon className="h-4 w-4" />
                                        </Button>
                                        <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('deleteQuota')}
                                            onClick={() => setToDelete(entitlement)}>
                                            <Trash2Icon className="h-4 w-4" />
                                        </Button>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}

            {dialog && (
                <QuotaDialog
                    key={dialog.key}
                    entitlement={dialog.entitlement}
                    isOpen
                    onOpenChange={(open) => !open && setDialog(undefined)}
                />
            )}

            <AlertDialog open={!!toDelete} onOpenChange={(open) => !open && setToDelete(undefined)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{t('deleteQuotaTitle', { name: toDelete?.name ?? '' })}</AlertDialogTitle>
                        <AlertDialogDescription>{t('deleteQuotaDescription', { count: toDelete?.assignedCount ?? 0 })}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={isPending}
                            onClick={() => toDelete && run(() => deleteDeepSearchEntitlement(toDelete.id))}
                        >
                            {t('deleteQuota')}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
};
