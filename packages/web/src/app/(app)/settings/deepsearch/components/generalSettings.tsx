'use client';

import { useTranslations } from "next-intl";
import { OrgRole } from "@sourcebot/db";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DeepSearchAdminData, updateDeepSearchSettings } from "@/features/deepSearch/admin/actions";
import { useAdminAction } from "./useAdminAction";

const ROLES: OrgRole[] = [OrgRole.OWNER, OrgRole.MEMBER, OrgRole.GUEST];

const SettingRow = ({ title, description, checked, disabled, onChange }: {
    title: string;
    description: string;
    checked: boolean;
    disabled: boolean;
    onChange: (checked: boolean) => void;
}) => (
    <div className="flex flex-row items-start justify-between gap-4 p-4 rounded-lg border">
        <div className="flex flex-col gap-1">
            <h4 className="font-medium text-sm">{title}</h4>
            <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={title} />
    </div>
);

export const GeneralSettings = ({ settings }: { settings: DeepSearchAdminData['settings'] }) => {
    const t = useTranslations('deepSearchSettings');
    const { run, isPending } = useAdminAction();

    const setRolePermission = (role: OrgRole, key: 'read' | 'write' | 'deep', value: boolean) => {
        const current = settings.rolePermissions[role];
        // Each permission requires the previous one (deep mode → run → view):
        // granting one grants those it needs, revoking one revokes those that need it.
        const next = key === 'deep'
            ? { read: value || current.read, write: value || current.write, deep: value }
            : key === 'write'
                ? { read: value || current.read, write: value, deep: value && current.deep }
                : { read: value, write: value && current.write, deep: value && current.deep };
        void run(() => updateDeepSearchSettings({ rolePermissions: { [role]: next } }));
    };

    return (
        <div className="flex flex-col gap-6">
            <SettingRow
                title={t('enabledTitle')}
                description={t('enabledDescription')}
                checked={settings.enabled}
                disabled={isPending}
                onChange={(enabled) => run(() => updateDeepSearchSettings({ enabled }))}
            />
            <SettingRow
                title={t('sharingTitle')}
                description={t('sharingDescription')}
                checked={settings.sharingEnabled}
                disabled={isPending}
                onChange={(sharingEnabled) => run(() => updateDeepSearchSettings({ sharingEnabled }))}
            />

            <div className="flex flex-col gap-2">
                <h4 className="font-medium text-sm">{t('rolePermissionsTitle')}</h4>
                <p className="text-sm text-muted-foreground">{t('rolePermissionsDescription')}</p>
                <div className="rounded-lg border">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>{t('role')}</TableHead>
                                <TableHead className="text-center">{t('permissionRead')}</TableHead>
                                <TableHead className="text-center">{t('permissionWrite')}</TableHead>
                                <TableHead className="text-center">{t('permissionDeep')}</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {ROLES.map((role) => (
                                <TableRow key={role}>
                                    <TableCell className="font-medium">{t(`roleName.${role}`)}</TableCell>
                                    <TableCell className="text-center">
                                        <Switch
                                            checked={settings.rolePermissions[role].read}
                                            disabled={isPending || !settings.enabled}
                                            onCheckedChange={(value) => setRolePermission(role, 'read', value)}
                                            aria-label={`${t(`roleName.${role}`)} ${t('permissionRead')}`}
                                        />
                                    </TableCell>
                                    <TableCell className="text-center">
                                        <Switch
                                            checked={settings.rolePermissions[role].write}
                                            disabled={isPending || !settings.enabled}
                                            onCheckedChange={(value) => setRolePermission(role, 'write', value)}
                                            aria-label={`${t(`roleName.${role}`)} ${t('permissionWrite')}`}
                                        />
                                    </TableCell>
                                    <TableCell className="text-center">
                                        <Switch
                                            checked={settings.rolePermissions[role].deep}
                                            disabled={isPending || !settings.enabled}
                                            onCheckedChange={(value) => setRolePermission(role, 'deep', value)}
                                            aria-label={`${t(`roleName.${role}`)} ${t('permissionDeep')}`}
                                        />
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
            </div>
        </div>
    );
};
