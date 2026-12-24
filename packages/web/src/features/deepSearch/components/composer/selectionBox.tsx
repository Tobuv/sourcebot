import { cn } from "@/lib/utils";
import { CheckIcon, MinusIcon } from "lucide-react";

export type SelectionState = 'all' | 'some' | 'none';

export const toAriaChecked = (state: SelectionState) => state === 'all' ? true : state === 'some' ? 'mixed' as const : false;

export const SelectionBox = ({ state }: { state: SelectionState }) => (
    <div
        className={cn(
            "mr-2 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-sm border border-primary",
            state === 'none' ? "opacity-50" : "bg-primary text-primary-foreground"
        )}
    >
        {state === 'all' && <CheckIcon className="h-4 w-4" />}
        {state === 'some' && <MinusIcon className="h-4 w-4" />}
    </div>
);
