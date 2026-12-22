/**
 * Long-lived message history for the MCP server, grouped by conversation.
 *
 * MessageBuffer only holds a short window for incremental reads. This store is the
 * archive: Zalo's old-message replay (cmd 510/511) fills it whenever the socket
 * (re)connects, and every live message is added on top.
 *
 * Inside a conversation messages are ordered by their Zalo `ts`, never by the moment
 * we received them, each msgId appears once, and only the newest N are kept.
 * Since 1.5.0 everything is also mirrored to a JSONL file in the session folder,
 * one message per line, so restarting the server no longer empties it.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** How many days of messages survive on disk (Zalo itself replays roughly two weeks). */
export const DEFAULT_KEEP_DAYS = 30;

const MS_PER_DAY = 86400000;

/** A message is usable only when it has an id (0 counts, null/undefined do not). */
const hasId = (m) => m !== null && m !== undefined && m.msgId !== null && m.msgId !== undefined;

const isSet = (v) => v !== null && v !== undefined;

const tsOf = (m) => m.timestamp || 0;

export class HistoryStore {
    /**
     * @param {number} maxPerThread - Cap per conversation; the oldest messages go first
     * @param {object} [opts]
     * @param {string|null} [opts.filePath] - JSONL file that carries history over restarts (1.5.0).
     *   Before that the store was memory-only: a Naota update or a crash restarted the server,
     *   only Zalo's short replay came back, and an older reply vanished from every read tool.
     *   Pass null for memory-only (used by tests).
     * @param {number} [opts.keepDays] - Messages older than this are dropped on load and on compaction
     * @param {() => number} [opts.now] - Clock override for tests
     */
    constructor(maxPerThread = 2000, { filePath = null, keepDays = DEFAULT_KEEP_DAYS, now = () => Date.now() } = {}) {
        /** @type {Map<string, Array>} conversation id → messages, oldest first */
        this._threads = new Map();
        this._maxPerThread = maxPerThread;
        this._filePath = filePath;
        this._keepMs = MS_PER_DAY * Math.max(1, keepDays);
        this._now = now;
        // Number of lines the file holds, so we know when it is worth rewriting.
        this._lines = 0;
        // Writing stays off while the file itself is being read back.
        this._persist = false;
        this._load();
        this._persist = Boolean(filePath);
    }

    /** Oldest timestamp that is still kept. */
    _cutoff() {
        return this._now() - this._keepMs;
    }

    /** Fill memory from the JSONL file, ignoring expired, id-less and unreadable lines. */
    _load() {
        const file = this._filePath;
        if (!file || !existsSync(file)) return;
        let text;
        try {
            text = readFileSync(file, "utf8");
        } catch (e) {
            console.error(`[history-store] Could not read ${file}: ${e.message}`);
            return;
        }
        const oldest = this._cutoff();
        const grouped = new Map();
        for (const raw of text.split("\n")) {
            if (raw.trim() === "") continue;
            this._lines += 1;
            let entry;
            try {
                entry = JSON.parse(raw);
            } catch {
                // Usually the last line, cut short when the process died while writing it.
                continue;
            }
            if (!entry || !entry.threadId || !hasId(entry) || tsOf(entry) < oldest) continue;
            const bucket = grouped.get(entry.threadId);
            if (bucket) bucket.push(entry);
            else grouped.set(entry.threadId, [entry]);
        }
        grouped.forEach((entries, tid) => this.ingest(tid, entries));
    }

    /** Write freshly added messages to the end of the file; compact if it has bloated. */
    _append(added) {
        if (!this._persist || added.length === 0) return;
        const file = this._filePath;
        try {
            mkdirSync(dirname(file), { recursive: true });
            let chunk = "";
            for (const m of added) chunk += `${JSON.stringify(m)}\n`;
            appendFileSync(file, chunk);
            this._lines += added.length;
            const limit = Math.max(10000, 2 * this.size());
            if (this._lines > limit) this.compact();
        } catch (e) {
            console.error(`[history-store] Could not write ${file}: ${e.message}`);
        }
    }

    /** Replace the file with only what is kept right now (no duplicates, evicted or expired lines). */
    compact() {
        const file = this._filePath;
        if (!file) return;
        const oldest = this._cutoff();
        let body = "";
        let written = 0;
        for (const [tid, msgs] of this._threads) {
            const alive = msgs.filter((m) => tsOf(m) >= oldest);
            if (alive.length === 0) {
                if (msgs.length !== 0) this._threads.delete(tid);
            } else if (alive.length < msgs.length) {
                this._threads.set(tid, alive);
            }
            for (const m of alive) {
                body += `${JSON.stringify(m)}\n`;
                written += 1;
            }
        }
        try {
            mkdirSync(dirname(file), { recursive: true });
            const staging = `${file}.tmp`;
            writeFileSync(staging, body);
            renameSync(staging, file);
            this._lines = written;
        } catch (e) {
            console.error(`[history-store] Could not compact ${file}: ${e.message}`);
        }
    }

    /**
     * Add messages to a conversation. Known msgIds are skipped, order is restored by
     * timestamp and only the newest `maxPerThread` stay.
     * @param {string} threadId
     * @param {Array<{msgId: string|number, timestamp?: number}>} messages - Normalized messages
     * @returns {number} How many were actually new
     */
    ingest(threadId, messages) {
        if (!threadId || !Array.isArray(messages) || messages.length === 0) return 0;

        if (!this._threads.has(threadId)) this._threads.set(threadId, []);
        const current = this._threads.get(threadId);
        const known = new Set();
        for (const m of current) known.add(String(m.msgId));

        const added = [];
        for (const candidate of messages) {
            if (!hasId(candidate)) continue;
            const key = String(candidate.msgId);
            if (known.has(key)) continue;
            known.add(key);
            added.push(candidate);
        }
        if (added.length === 0) return 0;

        // One by one: spreading a very long list into push() overflows the call stack.
        for (const m of added) current.push(m);
        current.sort((x, y) => tsOf(x) - tsOf(y));
        const overflow = current.length - this._maxPerThread;
        if (overflow > 0) this._threads.set(threadId, current.slice(overflow));
        this._append(added);
        return added.length;
    }

    /**
     * One page of a conversation, newest messages chosen first but returned oldest→newest.
     * Walk further back in time by passing the returned cursor as `before`.
     * @param {string} threadId
     * @param {object} [opts]
     * @param {number} [opts.limit=50] - Page size
     * @param {string|null} [opts.before=null] - Only messages older than this msgId
     * @returns {{ messages: Array, cursor: string|null, hasMore: boolean }}
     *          cursor is the oldest msgId of the page
     */
    read(threadId, { limit = 50, before = null } = {}) {
        return this.query({ threadId, limit, before });
    }

    /**
     * Filtered history, oldest→newest, paged backward with `before`. Without `threadId`
     * every conversation is searched together.
     * @param {object} [opts]
     * @param {string|null} [opts.threadId=null] - One conversation, or null for all
     * @param {string|null} [opts.senderId=null] - Only this sender's messages
     * @param {number|null} [opts.since=null] - Only timestamp >= since (epoch ms)
     * @param {number|null} [opts.until=null] - Only timestamp <= until (epoch ms)
     * @param {number} [opts.limit=50] - Page size
     * @param {string|null} [opts.before=null] - Only messages older than this msgId
     * @returns {{ messages: Array, cursor: string|null, hasMore: boolean }}
     *          cursor is the oldest msgId of the page
     */
    query({ threadId = null, senderId = null, since = null, until = null, limit = 50, before = null } = {}) {
        const sources = isSet(threadId) ? [this._threads.get(threadId) || []] : [...this._threads.values()];
        const wantSender = isSet(senderId) ? String(senderId) : null;

        const matches = sources.flat().filter((m) => {
            if (wantSender !== null && String(m.senderId) !== wantSender) return false;
            if (isSet(since) && m.timestamp < since) return false;
            if (isSet(until) && m.timestamp > until) return false;
            return true;
        });

        // Stable order across conversations: by time, and for the same millisecond by msgId
        // compared as text. Text comparison is deliberate, because ids need not be numeric.
        matches.sort((x, y) => x.timestamp - y.timestamp || String(x.msgId).localeCompare(String(y.msgId)));

        let pool = matches;
        if (isSet(before)) {
            // Zalo msgIds are global snowflakes, so the cursor is unambiguous even when
            // several conversations are merged. A cursor we no longer hold was trimmed away
            // by the cap, which means nothing older is left either.
            const anchor = String(before);
            const at = matches.findIndex((m) => String(m.msgId) === anchor);
            pool = at < 0 ? [] : matches.slice(0, at);
        }

        const start = Math.max(0, pool.length - limit);
        const page = pool.slice(start);
        return {
            // Copies, so enrichment by the caller (thread names...) never leaks into the store.
            messages: page.map((m) => Object.assign({}, m)),
            cursor: page.length ? String(page[0].msgId) : null,
            hasMore: pool.length > page.length,
        };
    }

    /**
     * Look up one stored message by msgId (zalo_add_reaction reads its cliMsgId from it).
     * @param {string} threadId
     * @param {string|number} msgId
     * @returns {object|null}
     */
    find(threadId, msgId) {
        const msgs = this._threads.get(threadId);
        if (!msgs || !isSet(msgId)) return null;
        const wanted = String(msgId);
        for (const m of msgs) if (String(m.msgId) === wanted) return m;
        return null;
    }

    /** Messages held for one conversation. */
    count(threadId) {
        const msgs = this._threads.get(threadId);
        return msgs ? msgs.length : 0;
    }

    /** Messages held over all conversations. */
    size() {
        return [...this._threads.values()].reduce((sum, msgs) => sum + msgs.length, 0);
    }

    /** The stored lists themselves, one per conversation, oldest first. Read only. */
    threads() {
        return this._threads.values();
    }

    /** Conversations that have an entry. */
    threadIds() {
        return [...this._threads.keys()];
    }
}

/**
 * Turn a since/until value into epoch milliseconds.
 * Numbers and digit-only strings are already milliseconds and are used unchecked (a value in
 * Unix seconds lands in 1970 and simply matches nothing; negative or fractional values pass).
 * "YYYY-MM-DD" means local midnight, or the last millisecond of that day when `isEnd` is set.
 * Anything else goes through Date parsing (ISO date-times and so on).
 * @param {string|number|null|undefined} value
 * @param {boolean} [isEnd=false] - Resolve a bare date to the end of the day
 * @returns {number|null} Milliseconds, or null when empty or not a date
 */
export function parseTimeBoundary(value, isEnd = false) {
    if (!isSet(value) || value === "") return null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const text = String(value).trim();
    if (/^\d+$/.test(text)) return Number(text);
    const bareDate = /^\d{4}-\d{2}-\d{2}$/.test(text);
    const parsed = new Date(bareDate ? `${text}T00:00:00` : text).getTime();
    if (Number.isNaN(parsed)) return null;
    if (bareDate && isEnd) return parsed + MS_PER_DAY - 1;
    return parsed;
}
