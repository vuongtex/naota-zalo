/**
 * Mapping from the raw message events zca-js emits to the two shapes the MCP server stores:
 * the live buffer entry (normalizeMessage) and the history entry (toHistoryMessage).
 * Only depends on extractMessageText, so the field mapping is easy to test on its own.
 */

import { extractMessageText } from "../utils/extract-message-text.js";

/** Present-and-not-null check that keeps 0 and "" (ids and timestamps can legitimately be 0). */
const has = (v) => v !== null && v !== undefined;

/** String form of an id, or null when Zalo did not send one. */
const idOrNull = (v) => (has(v) ? String(v) : null);

/** zca-js thread type to label: 0 is a direct chat, every other value a group. */
export function threadTypeLabel(type) {
    if (type === 0) return "dm";
    return "group";
}

/**
 * Split message content into text and a type label. A string is a plain text message; an object
 * (reply card, bubble, link, media...) is flattened to a readable line and keeps Zalo's msgType.
 * @param {*} rawContent - the event's data.content
 * @param {string} [msgType] - the event's data.msgType
 * @returns {{ isText: boolean, text: string, type: string }}
 */
export function resolveContent(rawContent, msgType) {
    if (typeof rawContent === "string") return { isText: true, text: rawContent, type: "text" };
    return { isText: false, text: extractMessageText(rawContent, msgType), type: msgType || "attachment" };
}

const LATITUDE = ["latitude", "lat"];
const LONGITUDE = ["longitude", "lng", "lon", "long"];

/**
 * Coordinates of a shared location that Zalo put in `content.params` (an object or its JSON text). The readable
 * text shows only the address, so without this the point itself was lost. Goes under Zalo's own field name:
 * `content: { params: { latitude, longitude } }`.
 * @param {*} content - the event's data.content
 * @param {string} [msgType] - the event's data.msgType
 * @returns {{ content?: { params: { latitude: number, longitude: number } } }} empty for anything else
 */
export function locationParams(content, msgType) {
    if (!String(msgType ?? "").includes("location")) return {};
    let params = content?.params;
    if (typeof params === "string") {
        try {
            params = JSON.parse(params);
        } catch {
            return {};
        }
    }
    const read = (names, limit) => {
        const raw = names.map((name) => params?.[name]).find((v) => has(v) && v !== "");
        const value = has(raw) ? Number(raw) : NaN;
        return Math.abs(value) <= limit ? value : null;
    };
    const latitude = read(LATITUDE, 90);
    const longitude = read(LONGITUDE, 180);
    if (latitude === null || longitude === null || (latitude === 0 && longitude === 0)) return {};
    return { content: { params: { latitude, longitude } } };
}

/**
 * The message this one quotes, if any. When the quoted message is media, `text` holds whatever
 * Zalo stored for it (often a serialized payload, not readable text).
 * @param {object} msg - zca-js message event
 * @returns {{ senderId: string|null, senderName: string|null, text: string|null, msgId: string|null } | null}
 */
export function extractReplyTo(msg) {
    const quote = msg.data?.quote;
    if (!quote) return null;
    const { ownerId, fromD, msg: quotedText, globalMsgId } = quote;
    return {
        senderId: has(ownerId) ? ownerId : null,
        senderName: has(fromD) ? fromD : null,
        text: has(quotedText) ? quotedText : null,
        msgId: idOrNull(globalMsgId),
    };
}

/**
 * User ids tagged in a group message.
 * @param {object} msg - zca-js message event
 * @returns {string[]|null} null when nobody is tagged
 */
export function extractMentions(msg) {
    const list = msg.data?.mentions;
    if (!Array.isArray(list) || list.length === 0) return null;
    return list.map((entry) => entry.uid);
}

/**
 * Live buffer entry for one incoming (or self-sent) message.
 * @param {object} msg - zca-js message event
 * @param {number} [timestamp] - when it was received, ms (now by default)
 * @returns {object}
 */
export function normalizeMessage(msg, timestamp = Date.now()) {
    const d = msg.data;
    const body = resolveContent(d.content, d.msgType);
    const media = !body.isText && d.content;
    return {
        id: d.msgId,
        // Zalo's client-side id for the same message; zalo_add_reaction needs it next to `id`.
        cliMsgId: idOrNull(d.cliMsgId),
        threadId: msg.threadId,
        threadType: threadTypeLabel(msg.type),
        senderId: d.uidFrom || null,
        senderName: d.dName || null,
        // True for anything sent from this very account: the owner's phone, staff sharing the login,
        // or an agent's reply. Readers show these as hand-typed replies and skip echoes of their own sends.
        isSelf: msg.isSelf === true,
        text: body.text,
        timestamp,
        type: body.type,
        attachment: media
            ? { type: d.msgType, url: d.content.href || null, description: d.content.title || null }
            : null,
        ...locationParams(d.content, d.msgType),
        replyTo: extractReplyTo(msg),
    };
}

/**
 * History store entry for a message, live or from Zalo's old_messages backfill. Unlike the live
 * entry it keeps Zalo's own send time (data.ts) so a backfilled thread sorts in the right order.
 * @param {object} msg - zca-js message event
 * @param {number} [fallbackTs] - used when data.ts is missing (now by default)
 * @returns {object}
 */
export function toHistoryMessage(msg, fallbackTs = Date.now()) {
    const d = msg.data ?? {};
    const body = resolveContent(d.content, d.msgType);
    const link = (!body.isText && d.content?.href) || null;
    return {
        msgId: d.msgId,
        cliMsgId: idOrNull(d.cliMsgId),
        threadId: msg.threadId,
        threadType: threadTypeLabel(msg.type),
        senderId: d.uidFrom || null,
        senderName: d.dName || null,
        isSelf: msg.isSelf === true,
        text: body.text,
        timestamp: has(d.ts) ? Number(d.ts) : fallbackTs,
        type: body.type,
        // Kept so a picture or file can still be fetched when the live entry is gone.
        ...(link ? { attachment: { type: d.msgType, url: link, description: d.content.title || null } } : {}),
        ...locationParams(d.content, d.msgType),
        replyTo: extractReplyTo(msg),
        mentions: extractMentions(msg),
    };
}
