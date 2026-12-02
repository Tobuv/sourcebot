'use client';

import { useToast } from "@/components/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { setChatAttachmentLimits } from "@/features/chat/attachmentLimitsActions";
import { ATTACHMENT_LIMIT_BOUNDS, AttachmentLimits, DEFAULT_ATTACHMENT_LIMITS, formatBytes } from "@/features/chat/attachments";
import { isServiceError } from "@/lib/utils";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { FormEvent, useState } from "react";

const MB = 1024 * 1024;

type Key = keyof AttachmentLimits;
type FieldSpec = { key: Key; unit: 'mb' | 'count' };

const SECTIONS: { id: 'text' | 'images'; fields: FieldSpec[]; totalKey: Key; singleKey: Key }[] = [
    {
        id: 'text',
        fields: [
            { key: 'maxFileBytes', unit: 'mb' },
            { key: 'maxTotalBytes', unit: 'mb' },
            { key: 'maxFiles', unit: 'count' },
        ],
        singleKey: 'maxFileBytes',
        totalKey: 'maxTotalBytes',
    },
    {
        id: 'images',
        fields: [
            { key: 'maxImageBytes', unit: 'mb' },
            { key: 'maxTotalImageBytes', unit: 'mb' },
            { key: 'maxImages', unit: 'count' },
        ],
        singleKey: 'maxImageBytes',
        totalKey: 'maxTotalImageBytes',
    },
];

const UNITS: Record<Key, FieldSpec['unit']> = Object.fromEntries(
    SECTIONS.flatMap((section) => section.fields.map((field) => [field.key, field.unit])),
) as Record<Key, FieldSpec['unit']>;

const toInput = (key: Key, value: number) => UNITS[key] === 'mb' ? String(Math.round((value / MB) * 100) / 100) : String(value);
const fromInput = (key: Key, value: string) => UNITS[key] === 'mb' ? Math.round(Number(value) * MB) : Number(value);
const formatValue = (key: Key, value: number) => UNITS[key] === 'mb' ? formatBytes(value) : String(value);

const toInputs = (limits: AttachmentLimits) =>
    Object.fromEntries((Object.keys(limits) as Key[]).map((key) => [key, toInput(key, limits[key])])) as Record<Key, string>;

export const AttachmentLimitsSettings = ({ limits }: { limits: AttachmentLimits }) => {
    const t = useTranslations('settings.ask');
    const { toast } = useToast();
    const router = useRouter();
    const [inputs, setInputs] = useState<Record<Key, string>>(() => toInputs(limits));
    const [errors, setErrors] = useState<Partial<Record<Key, string>>>({});
    const [isSaving, setIsSaving] = useState(false);

    const validate = (): AttachmentLimits | undefined => {
        const nextErrors: Partial<Record<Key, string>> = {};
        const values = {} as AttachmentLimits;
        for (const key of Object.keys(DEFAULT_ATTACHMENT_LIMITS) as Key[]) {
            const raw = inputs[key].trim();
            const value = fromInput(key, raw);
            const { min, max } = ATTACHMENT_LIMIT_BOUNDS[key];
            const isInteger = UNITS[key] === 'count' ? Number.isInteger(value) : true;
            if (!raw || !Number.isFinite(value) || !isInteger || value < min || value > max) {
                nextErrors[key] = t('rangeError', { min: formatValue(key, min), max: formatValue(key, max) });
            }
            values[key] = value;
        }
        for (const section of SECTIONS) {
            if (!nextErrors[section.totalKey] && !nextErrors[section.singleKey] && values[section.totalKey] < values[section.singleKey]) {
                nextErrors[section.totalKey] = t('totalBelowSingleError');
            }
        }
        setErrors(nextErrors);
        return Object.keys(nextErrors).length === 0 ? values : undefined;
    };

    const save = async (value: AttachmentLimits | null) => {
        setIsSaving(true);
        const result = await setChatAttachmentLimits(value);
        setIsSaving(false);
        if (isServiceError(result)) {
            toast({ description: t('saveFailed', { reason: result.message }), variant: "destructive" });
            return;
        }
        setInputs(toInputs(result));
        setErrors({});
        toast({ description: t('saved') });
        router.refresh();
    };

    const onSubmit = (event: FormEvent) => {
        event.preventDefault();
        const value = validate();
        if (value) {
            save(value);
        }
    };

    return (
        <form onSubmit={onSubmit} className="flex flex-col gap-6 max-w-xl">
            {SECTIONS.map((section) => (
                <div key={section.id} className="flex flex-col gap-4 rounded-md border p-4">
                    <div>
                        <h4 className="text-sm font-medium">{t(`${section.id}.title`)}</h4>
                        <p className="text-xs text-muted-foreground">{t(`${section.id}.description`)}</p>
                    </div>
                    {section.fields.map(({ key, unit }) => {
                        const { min, max } = ATTACHMENT_LIMIT_BOUNDS[key];
                        return (
                            <div key={key} className="flex flex-col gap-1.5">
                                <Label htmlFor={key}>{t(`fields.${key}`)}</Label>
                                <div className="flex items-center gap-2">
                                    <Input
                                        id={key}
                                        type="number"
                                        inputMode={unit === 'mb' ? 'decimal' : 'numeric'}
                                        step={unit === 'mb' ? '0.1' : '1'}
                                        min={0}
                                        value={inputs[key]}
                                        onChange={(event) => setInputs((previous) => ({ ...previous, [key]: event.target.value }))}
                                        className="w-32"
                                    />
                                    <span className="text-sm text-muted-foreground">{unit === 'mb' ? 'MB' : t('countUnit')}</span>
                                </div>
                                {errors[key] ? (
                                    <p className="text-xs text-destructive">{errors[key]}</p>
                                ) : (
                                    <p className="text-xs text-muted-foreground">
                                        {t('rangeHint', { min: formatValue(key, min), max: formatValue(key, max), default: formatValue(key, DEFAULT_ATTACHMENT_LIMITS[key]) })}
                                    </p>
                                )}
                            </div>
                        );
                    })}
                </div>
            ))}
            <p className="text-xs text-muted-foreground">{t('contextWarning')}</p>
            <div className="flex gap-2">
                <Button type="submit" disabled={isSaving}>
                    {isSaving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    {t('save')}
                </Button>
                <Button type="button" variant="outline" disabled={isSaving} onClick={() => save(null)}>
                    {t('restoreDefaults')}
                </Button>
            </div>
        </form>
    );
}
