/**
 * Finds the newest known message of one conversation. Zalo erases a conversation "up to and including this
 * message", so deleting needs its three ids (global id, client id, sender).
 *
 * Direct chats: only the messages the MCP server saved in this account's folder. Asking Zalo would need a second
 * live connection, which evicts the running one. Groups: Zalo's cloud message service is asked as well.
 */

import { HISTORY_FILE, storedMessages } from "./stored-messages.js";
import { within } from "../utils/deadline.js";

const ASK_ZALO_MS = 15_000;

const filled = (v) => v !== null && v !== undefined && v !== "" && String(v) !== "0";

/** {ts, ids} when the record names all three ids, else null. */
function candidate(ownerId, cliMsgId, globalMsgId, ts) {
    if (![ownerId, cliMsgId, globalMsgId].every(filled)) return null;
    const ids = { ownerId: String(ownerId), cliMsgId: String(cliMsgId), globalMsgId: String(globalMsgId) };
    return { ts: Number(ts) || 0, ids };
}

async function fromZalo(api, groupId, waitMs) {
    let page;
    try {
        page = (await within(api.getCloudMessage(groupId), waitMs))?.groupMsgs;
    } catch {
        return []; // the saved messages may still know the last one
    }
    return (Array.isArray(page) ? page : [])
        .map((entry) => entry?.data)
        .filter((d) => d && String(d.idTo) === groupId)
        .map((d) => candidate(d.uidFrom, d.cliMsgId, d.msgId, d.ts));
}

/**
 * @param {object} api - zca-js API
 * @param {string} threadId
 * @param {number} type - 0 person, 1 group
 * @param {object} [opts] - for tests
 * @param {string} [opts.filePath] - history file
 * @param {number} [opts.waitMs] - how long Zalo may take
 * @returns {Promise<{ownerId: string, cliMsgId: string, globalMsgId: string}|null>} null when none is known
 */
export async function findLastMessage(api, threadId, type, { filePath = HISTORY_FILE, waitMs = ASK_ZALO_MS } = {}) {
    const id = String(threadId);
    const found = storedMessages(id, type, filePath).map((m) =>
        candidate(m.senderId, m.cliMsgId, m.msgId, m.timestamp),
    );
    if (type === 1) found.push(...(await fromZalo(api, id, waitMs)));
    let newest = null;
    for (const c of found) if (c && (!newest || c.ts >= newest.ts)) newest = c;
    return newest?.ids ?? null;
}
