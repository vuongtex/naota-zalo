/**
 * Decides which conversations the MCP server listens to and which incoming messages are
 * worth keeping (stickers, tiny emoji replies and system notices are dropped as noise).
 */

/** Message types that are notices rather than something a person wrote. */
const NOTICE_TYPES = new Set(["system", "join", "leave", "pin", "unpin", "rename"]);

/** Watch rules used when the config gives none: every direct chat and every group. */
const WATCH_EVERYTHING = ["dm:*", "group:*"];

/** Text made only of whitespace and emoji characters (Unicode `Emoji` property). */
const ONLY_EMOJI = /^[\s\p{Emoji}]*$/u;

/**
 * Does one watch rule cover this conversation?
 * Rules: "*" or "*:*" (anything), "<type>:*" (all of one type), "<type>:<id>" (exactly one).
 */
function ruleCovers(rule, threadId, threadType) {
    switch (rule) {
        case "*":
        case "*:*":
        case `${threadType}:*`:
            return true;
        default:
            return rule === `${threadType}:${threadId}`;
    }
}

export class ThreadFilter {
    /**
     * @param {object} config - MCP config object
     * @param {string[]} [config.watchThreads] - rules such as ["dm:*", "group:support"]; all chats when absent
     * @param {string[]} [config.triggerKeywords] - words that mark a message as needing attention
     */
    constructor(config) {
        this._rules = config.watchThreads || WATCH_EVERYTHING;
        const words = config.triggerKeywords || [];
        this._keywords = words.map((word) => word.toLowerCase());
    }

    /**
     * Whether a conversation matches at least one watch rule.
     * @param {string} threadId - conversation id as Zalo reports it
     * @param {"group"|"dm"} threadType
     * @returns {boolean}
     */
    shouldWatch(threadId, threadType) {
        return this._rules.some((rule) => ruleCovers(rule, threadId, threadType));
    }

    /**
     * Whether a message survives the noise filter. Dropped: notices (join, leave, pin...),
     * stickers, and texts shorter than 3 characters made only of emoji or whitespace.
     * Everything else stays, images, files and links included.
     * @param {object} message - normalized message
     * @returns {boolean}
     */
    shouldKeep(message) {
        const { type, text } = message;
        if (type === "sticker" || (type && NOTICE_TYPES.has(type))) return false;
        const tinyEmoji = Boolean(text) && text.length < 3 && ONLY_EMOJI.test(text);
        return !tinyEmoji;
    }

    /**
     * Whether the message text contains any trigger keyword (case is ignored).
     * Always false when no keywords are configured or the message has no text.
     * @param {object} message - normalized message
     * @returns {boolean}
     */
    isTrigger(message) {
        const text = message.text;
        if (!text || this._keywords.length === 0) return false;
        const haystack = text.toLowerCase();
        return this._keywords.some((word) => haystack.includes(word));
    }
}
