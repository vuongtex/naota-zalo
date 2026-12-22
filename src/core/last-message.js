/**
 * Finds the newest known message of one conversation. Zalo erases a conversation "up to and including this
 * message", so deleting needs its three ids (global id, client id, sender).
 *
 * Direct chats: only the history file the MCP server keeps in this account's folder. Asking Zalo would need a
 * second live connection, which evicts the running one. Groups: Zalo's own history request is tried as well.
 */

import { join } from "node:path";
import { CONFIG_DIR } from "./credentials.js";
import { HistoryStore } from "../mcp/history-store.js";
import { threadTypeLabel } from "../mcp/message-normalize.js";

const GROUP_PAGE = 50;
// The file is only read here; the MCP server decides what expires.
const ANY_AGE_DAYS = 36500;

const filled = (v) => v !== null && v !== undefined && v !== "" && String(v) !== "0";

/** {ts, ids} when the record names all three ids, else null. */
function candidate(ownerId, cliMsgId, globalMsgId, ts) {
    if (![ownerId, cliMsgId, globalMsgId].every(filled)) return null;
    const ids = { ownerId: String(ownerId), cliMsgId: String(cliMsgId), globalMsgId: String(globalMsgId) };
    return { ts: Number(ts) || 0, ids };
}

function fromHistoryFile(threadId, type, filePath) {
    const kind = threadTypeLabel(type);
    const store = new HistoryStore(Number.MAX_SAFE_INTEGER, { filePath, keepDays: ANY_AGE_DAYS });
    // Group and personal ids are separate number spaces: a record of the other kind is another conversation.
    return store
        .query({ threadId, limit: Number.MAX_SAFE_INTEGER })
        .messages.filter((m) => String(m.threadId) === threadId && m.threadType === kind)
        .map((m) => candidate(m.senderId, m.cliMsgId, m.msgId, m.timestamp));
}

async function fromGroupHistory(api, groupId) {
    let page;
    try {
        page = (await api.getGroupChatHistory(groupId, GROUP_PAGE))?.groupMsgs;
    } catch {
        return []; // the file may still know the last message
    }
    return (Array.isArray(page) ? page : [])
        .map((entry) => entry?.data || entry)
        .filter((d) => d && String(d.idTo) === groupId)
        .map((d) => candidate(d.uidFrom, d.cliMsgId, d.msgId, d.ts));
}

/**
 * @param {object} api - zca-js API
 * @param {string} threadId
 * @param {number} type - 0 person, 1 group
 * @param {string} [filePath] - history file, for tests
 * @returns {Promise<{ownerId: string, cliMsgId: string, globalMsgId: string}|null>} null when none is known
 */
export async function findLastMessage(api, threadId, type, filePath = join(CONFIG_DIR, "history.jsonl")) {
    const id = String(threadId);
    const found = fromHistoryFile(id, type, filePath);
    if (type === 1) found.push(...(await fromGroupHistory(api, id)));
    let newest = null;
    for (const c of found) if (c && (!newest || c.ts >= newest.ts)) newest = c;
    return newest?.ids ?? null;
}
