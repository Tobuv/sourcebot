import Link from "next/link";
import { Button } from "@/components/ui/button";

/** A centered message shown instead of Deep Search when it cannot be used. */
export const DeepSearchNotice = ({
    title,
    description,
    action,
}: {
    title: string;
    description: string;
    action?: { label: string, href: string };
}) => (
    <div className="flex flex-col items-center text-center gap-2 border rounded-md p-8 w-full">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-sm text-muted-foreground max-w-md">{description}</p>
        {action && (
            <Button asChild size="sm" className="mt-2">
                <Link href={action.href}>{action.label}</Link>
            </Button>
        )}
    </div>
);
