/**
 * Logic of the MCP tool `zalo_send_file`, kept apart from the registration so it can be tested
 * with a fake API.
 *
 * The tool runs inside `mcp start`, the one process whose listener is connected, so Zalo's
 * upload confirmation reaches it (see core/send-files.js). It sends only files placed in the
 * session's outbox folder: the tool is visible to the model, and a free path would let one
 * crafted prompt send any file on the server (credentials, keys) to a chat.
 */

import { basename } from "node:path";
import {
    filesInside,
    mentionProblem,
    OUTBOX_DIR,
    parseMentions,
    sendAttachments,
    UPLOAD_CONFIRM_TIMEOUT_MS,
} from "../core/send-files.js";

/** zca-js MAX_FILE is read from Zalo settings at login; keep one call small anyway. */
export const MAX_FILES_PER_SEND = 10;

/**
 * Send files from the outbox to a thread.
 * @param {object} api - zca-js API instance holding the live listener
 * @param {{ threadId: string, threadType?: number, paths: string[], caption?: string, mentions?: string[] }} args
 *   mentions: `pos:userId:len` items, the syntax of `msg send --mention`
 * @param {{ outbox?: string, timeoutMs?: number }} [opts]
 * @returns {Promise<{ success: true, sent: number, files: string[], messageIds: string[], tagged?: boolean, note?: string }>}
 *   `tagged` is there only when mentions were asked for; `note` says why nobody was tagged
 */
export async function sendFileFromOutbox(api, args, opts = {}) {
    const { threadId, threadType = 0, paths, caption = "" } = args;
    if (!paths?.length) throw new Error("No paths given");
    if (paths.length > MAX_FILES_PER_SEND) throw new Error(`At most ${MAX_FILES_PER_SEND} files per send`);
    const files = filesInside(paths, opts.outbox ?? OUTBOX_DIR);
    const mentions = parseMentions(args.mentions);
    const note = mentions.length ? mentionProblem(mentions, { msg: caption, paths: files }, Number(threadType)) : null;
    const content = { msg: caption, paths: files, mentions: note ? [] : mentions };
    const result = await sendAttachments(api, content, threadId, Number(threadType), {
        timeoutMs: opts.timeoutMs ?? UPLOAD_CONFIRM_TIMEOUT_MS,
    });
    const messageIds = (result?.attachment ?? [])
        .map((a) => a?.msgId)
        .filter((id) => id !== undefined && id !== null)
        .map(String);
    const sent = { success: true, sent: files.length, files: files.map((f) => basename(f)), messageIds };
    if (!mentions.length) return sent;
    return note ? { ...sent, tagged: false, note } : { ...sent, tagged: true };
}
