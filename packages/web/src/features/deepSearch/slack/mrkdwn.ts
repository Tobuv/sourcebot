/**
 * Converts (portable) Markdown to Slack's mrkdwn. Handles what answers
 * commonly contain: headings, bold, links, lists and code; other syntax
 * (e.g. tables) is left as is. Code blocks and inline code are not touched.
 * @see https://api.slack.com/reference/surfaces/formatting
 */
export const markdownToMrkdwn = (markdown: string): string => {
    const segments = markdown.split(/(```[\s\S]*?```)/g);
    return segments.map((segment) => {
        if (segment.startsWith('```')) {
            // Slack does not support a language after the opening fence.
            return segment.replace(/^```[^\n]*\n/, '```\n');
        }
        return segment.split(/(`[^`\n]+`)/g).map((part) => {
            if (part.startsWith('`') && part.endsWith('`') && part.length > 1) {
                return part;
            }
            return convertInline(part);
        }).join('');
    }).join('');
};

const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const convertInline = (text: string) => {
    // Collect links first so their URLs are not altered by the other rules.
    const links: string[] = [];
    let result = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) => {
        links.push(`<${url}|${escapeText(label).replace(/\|/g, '¦')}>`);
        return `\u0000${links.length - 1}\u0000`;
    });
    result = escapeText(result)
        // Headings become bold lines.
        .replace(/^#{1,6}\s+(.+?)\s*#*$/gm, (_, heading: string) => `*${heading.replace(/\*\*/g, '')}*`)
        // Bold (**x** or __x__) becomes *x*.
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/__(.+?)__/g, '*$1*')
        // Strikethrough.
        .replace(/~~(.+?)~~/g, '~$1~')
        // List bullets.
        .replace(/^(\s*)[-*+]\s+/gm, '$1• ')
        // Horizontal rules.
        .replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, '──────────');
    return result.replace(/\u0000(\d+)\u0000/g, (_, index: string) => links[Number(index)]);
};

/**
 * Truncates mrkdwn to fit in a Slack message, preferring a line break and
 * keeping code fences balanced.
 */
export const truncateMrkdwn = (text: string, maxLength: number): { text: string, truncated: boolean } => {
    if (text.length <= maxLength) {
        return { text, truncated: false };
    }
    let cut = text.slice(0, maxLength);
    const lastBreak = cut.lastIndexOf('\n');
    if (lastBreak > maxLength * 0.6) {
        cut = cut.slice(0, lastBreak);
    }
    if ((cut.match(/```/g) ?? []).length % 2 === 1) {
        cut += '\n```';
    }
    return { text: `${cut.trimEnd()}\n…`, truncated: true };
};
