/** Read-only view of the history file the MCP server keeps, for one-shot commands of the same account. */

import { join } from "node:path";
import { CONFIG_DIR } from "./credentials.js";
import { HistoryStore } from "../mcp/history-store.js";
import { threadTypeLabel } from "../mcp/message-normalize.js";

export const HISTORY_FILE = join(CONFIG_DIR, "history.jsonl");

// The file is only read here; the MCP server decides what expires.
const ANY_AGE_DAYS = 36500;

/**
 * Saved messages of one conversation, oldest first. Personal and group ids are separate number spaces, so a
 * record of the other kind belongs to another conversation and is left out.
 * @param {string} threadId
 * @param {number} type - 0 person, 1 group
 * @param {string} [filePath]
 * @returns {Array<object>} history entries (see toHistoryMessage)
 */
export function storedMessages(threadId, type, filePath = HISTORY_FILE) {
    const id = String(threadId);
    const kind = threadTypeLabel(type);
    return new HistoryStore(Number.MAX_SAFE_INTEGER, { filePath, keepDays: ANY_AGE_DAYS })
        .query({ threadId: id, limit: Number.MAX_SAFE_INTEGER })
        .messages.filter((m) => String(m.threadId) === id && m.threadType === kind);
}
