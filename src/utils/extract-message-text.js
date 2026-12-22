/**
 * Turn the object content of a non-text Zalo message (a reply, bubble, link card, recommendation...)
 * into one readable line.
 *
 * Fields are tried in this order and the first non-empty one wins: params.message, description,
 * title, text, msg, href, then content when it is a string. A small object with none of them is
 * shown as JSON; anything else becomes a bare "[type]" label.
 */

const READABLE = [
    (c) => c.params?.message,
    (c) => c.description,
    (c) => c.title,
    (c) => c.text,
    (c) => c.msg,
    (c) => c.href,
    (c) => (typeof c.content === "string" ? c.content : undefined),
];

/** Longest JSON dump (exclusive) still worth showing inline. */
const INLINE_JSON_LIMIT = 200;

export function extractMessageText(content, msgType) {
    const label = msgType || "attachment";
    if (content === null || typeof content !== "object") return `[${label}]`;

    for (const pick of READABLE) {
        const value = pick(content);
        if (value) return value;
    }

    let dump = null;
    try {
        dump = JSON.stringify(content);
    } catch {
        // circular or otherwise not serializable: fall through to the label
    }
    if (typeof dump === "string" && dump.length < INLINE_JSON_LIMIT) return `[${msgType || "object"}: ${dump}]`;
    return `[${label}]`;
}
