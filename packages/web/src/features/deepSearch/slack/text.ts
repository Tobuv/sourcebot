/**
 * Turns the text of a Slack message that mentions the bot into a question:
 * removes mentions of the bot, unwraps links (`<url|label>` → `url`, so that
 * conversation URLs reach the agent) and decodes Slack's HTML escapes.
 */
export const stripMention = (text: string, botUserId: string | undefined): string => {
    const withoutMention = botUserId
        ? text.replace(new RegExp(`<@${botUserId}(\\|[^>]*)?>`, 'g'), '')
        : text.replace(/^\s*<@[A-Z0-9]+(\|[^>]*)?>/, '');
    return withoutMention
        .replace(/<(https?:\/\/[^|>]+)(\|[^>]*)?>/g, '$1')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim();
};
