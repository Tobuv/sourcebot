import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { __unsafePrisma } from "@/prisma";

interface PageProps {
    params: Promise<{ id: string }>;
}

/**
 * Ask has been replaced by Deep Search. Old chat links open the conversation the
 * chat was migrated to: public chats through their share link (as anyone with
 * the chat link could view them), others through the regular page, which checks
 * access.
 */
export default async function Page({ params }: PageProps) {
    const { id } = await params;
    const [session, conversation] = await Promise.all([
        auth(),
        __unsafePrisma.deepSearchConversation.findUnique({
            where: { legacyChatId: id },
            select: { id: true, createdById: true, shareToken: true },
        }),
    ]);

    if (!conversation) {
        redirect('/deepsearch');
    }

    const isOwner = !!session?.user && session.user.id === conversation.createdById;
    if (conversation.shareToken && !isOwner) {
        redirect(`/deepsearch/shared/${conversation.shareToken}`);
    }
    redirect(`/deepsearch/${conversation.id}`);
}
