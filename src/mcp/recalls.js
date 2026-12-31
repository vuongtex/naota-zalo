/**
 * A message taken back while the server is listening. zca-js reports it as its own `undo` event, not as a
 * message, so it was lost here. normalizeUndo turns it into a live-buffer entry of `type: "undo"` that points at the
 * message it removes, the shape reactions have.
 *
 * Only a reader that asks (`recalls: true` on zalo_get_messages) gets these entries: a NAOTA from before 1.189 would
 * file one as a message the customer sent and hand it to the bot. Free of zca-js imports, so it is easy to test.
 */

import { threadTypeLabel } from "./message-normalize.js";

export const UNDO_TYPE = "undo";

/** An id Zalo really gave: 0 and "0" stand for "none". */
const realId = (v) => (v === null || v === undefined || /^0*$/.test(String(v)) ? null : String(v));

/**
 * @param {object} undo - zca-js Undo { data, threadId, isSelf, isGroup }
 * @param {number} [timestamp] - receive time in ms (now by default)
 * @returns {object|null} null when the event names no message
 */
export function normalizeUndo(undo, timestamp = Date.now()) {
    const d = undo?.data ?? {};
    const targetMsgId = realId(d.content?.globalMsgId);
    const targetCliMsgId = realId(d.content?.cliMsgId);
    if (!targetMsgId && !targetCliMsgId) return null;
    return {
        // Never the id of a real message, so a lookup by id cannot land on this entry.
        id: `undo-${targetMsgId ?? targetCliMsgId}`,
        threadId: undo.threadId,
        threadType: threadTypeLabel(undo.isGroup ? 1 : 0),
        senderId: d.uidFrom || null,
        senderName: d.dName || null,
        isSelf: undo.isSelf === true,
        text: null,
        timestamp,
        type: UNDO_TYPE,
        attachment: null,
        replyTo: null,
        undo: { targetMsgId, targetCliMsgId },
    };
}
