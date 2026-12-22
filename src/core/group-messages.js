/**
 * Recent messages of a group. Zalo closed the old group history address in 2026 (it answers 404 for good); its
 * web app now reads a "cloud message" service, zca-js `getCloudMessage`. That service only shows what this sign-in
 * may see, in practice messages sent after the QR scan, and marks a page it cut short as filtered. So the answer
 * is joined with what the MCP server saved on this machine, and says plainly when it may have holes.
 */

import { HISTORY_FILE, storedMessages } from "./stored-messages.js";
import { within } from "../utils/deadline.js";

/** Time for all requests of one read together, so a caller with a 60 s limit still gets the answer. */
export const READ_BUDGET_MS = 25_000;
const MAX_PAGES = 10;
/** Zalo's "stop retry": nothing more this session can load. */
const NOTHING_MORE = -69;

/** Zalo writes a group id with or without a leading "g". */
const bareId = (id) => String(id).replace(/^g(?=\d)/, "");

const timeOf = (ts) => Number(ts) || 0;

/** Pages of the cloud service, newest first, until `count` messages are there or it has no more to give. */
async function fromZalo(api, groupId, count, budgetMs) {
    const deadline = Date.now() + budgetMs;
    const got = { rows: new Map(), more: false, filtered: false, problem: null };
    let cursor;
    let isOld;
    try {
        for (let page = 0; page < MAX_PAGES && got.rows.size < count; page++) {
            const left = deadline - Date.now();
            if (left <= 0) throw new Error("Zalo took too long");
            const answer = await within(api.getCloudMessage(groupId, cursor, { isOld }), left);
            const list = Array.isArray(answer?.groupMsgs) ? answer.groupMsgs : [];
            for (const raw of list) {
                const id = raw?.data?.msgId;
                // The service answers for one group; anything else is not ours to show.
                if (id && bareId(raw.data.idTo ?? groupId) === bareId(groupId)) got.rows.set(String(id), raw);
            }
            got.more = Number(answer?.hasMore) === 1;
            if (Number(answer?.isFiltered) === 1) got.filtered = true;
            const next = answer?.lastMsgId ? String(answer.lastMsgId) : "";
            if (!got.more || !next || next === cursor || (list.length === 0 && got.filtered)) break;
            cursor = next;
            isOld = answer.isOld;
        }
    } catch (e) {
        if (Number(e?.code) !== NOTHING_MORE) got.problem = e.message || String(e);
        got.more = false;
    }
    return got;
}

/**
 * The newest `count` messages of a group, oldest first.
 * @param {object} api - zca-js API
 * @param {string} groupId
 * @param {number} count
 * @param {object} [opts]
 * @param {string} [opts.filePath] - saved history, for tests
 * @param {number} [opts.budgetMs]
 * @returns {Promise<{items: Array<{raw?: object, saved?: object, ts: number}>, hasMore: boolean, complete: boolean,
 *   source: "zalo"|"local"|"both", note: string|null}>} `raw` is a zca-js GroupMessage, `saved` a history entry
 * @throws when Zalo gave nothing and nothing is saved here either
 */
export async function readGroupMessages(
    api,
    groupId,
    count,
    { filePath = HISTORY_FILE, budgetMs = READ_BUDGET_MS } = {},
) {
    if (!Number.isInteger(count) || count < 1) throw new Error("the number of messages must be a whole number above 0");
    const id = String(groupId);
    const cloud = await fromZalo(api, id, count, budgetMs);
    const items = [...cloud.rows.values()].map((raw) => ({ raw, ts: timeOf(raw.data.ts) }));
    const fromCloud = items.length;

    // Enough from Zalo in one unbroken run: no need for the file. A short answer proves nothing, since messages from
    // before the sign-in are left out without always being marked as filtered.
    const enough = !cloud.problem && !cloud.filtered && fromCloud >= count;
    if (!enough) {
        for (const saved of storedMessages(id, 1, filePath)) {
            if (!cloud.rows.has(String(saved.msgId))) items.push({ saved, ts: timeOf(saved.timestamp) });
        }
    }
    if (items.length === 0) {
        const why = cloud.problem ? `Zalo refused (${cloud.problem})` : "Zalo shows none to this sign-in";
        throw new Error(`${why}, and no message of this group is saved on this machine yet`);
    }

    items.sort((a, b) => a.ts - b.ts);
    const shown = items.slice(-count);
    const zaloRows = shown.filter((m) => m.raw).length;
    let note = null;
    if (!enough) {
        note = cloud.problem
            ? `Zalo did not return the group's messages (${cloud.problem}); older or missed ones may be missing here.`
            : "Zalo only shows messages sent after this account signed in here; older or missed ones may be missing.";
    }
    return {
        items: shown,
        hasMore: cloud.more || items.length > shown.length,
        complete: enough,
        source: zaloRows === shown.length ? "zalo" : zaloRows === 0 ? "local" : "both",
        note,
    };
}
