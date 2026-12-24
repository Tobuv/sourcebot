'use client';

import { TelescopeIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { Toggle } from "@/components/ui/toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Switches the next question between standard and deep mode. */
export const DeepModeToggle = ({
    pressed,
    onPressedChange,
    disabled,
}: {
    pressed: boolean;
    onPressedChange: (pressed: boolean) => void;
    disabled?: boolean;
}) => {
    const t = useTranslations('deepSearch');
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Toggle
                    variant="outline"
                    pressed={pressed}
                    onPressedChange={onPressedChange}
                    disabled={disabled}
                    aria-label={t('deepMode')}
                    className={cn(
                        "h-6 w-auto px-2 gap-1 text-xs font-normal [&_svg]:size-3.5",
                        "data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground",
                    )}
                >
                    <TelescopeIcon />
                    {t('deepMode')}
                </Toggle>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">{t('deepModeDescription')}</TooltipContent>
        </Tooltip>
    );
};
