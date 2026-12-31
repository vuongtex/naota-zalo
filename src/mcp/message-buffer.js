/**
 * In-memory store of recent incoming messages, grouped by conversation.
 *
 * Every message that enters gets a number (`_cursor`) from one counter shared by all
 * conversations, so a reader can remember the last number it saw and later ask only for
 * what came after it. Both MCP transports (stdio and HTTP) use the same instance type.
 *
 * Each conversation keeps at most `maxSize` messages and drops anything whose `timestamp`
 * is `maxAge` ms or more in the past; this trimming happens whenever that conversation
 * receives a new message.
 */

import { UNDO_TYPE } from "./recalls.js";

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

/** Compare two ids the way Zalo hands them over: sometimes a number, sometimes a string. */
function sameId(message, wanted) {
    return String(message.id) === wanted;
}

export class MessageBuffer {
    /**
     * @param {number} maxSize - most messages one conversation may hold; older ones go first
     * @param {number} maxAge - age in ms at which a message is dropped (2 hours unless given)
     */
    constructor(maxSize = 500, maxAge = TWO_HOURS_MS) {
        this._maxSize = maxSize;
        this._maxAge = maxAge;
        /** @type {Map<string, { items: Array<object>, touched: number }>} conversation id -> its slot */
        this._threads = new Map();
        /** Number handed to the latest message; 0 while nothing has arrived. */
        this._globalCursor = 0;
        /** @type {((cursor: number) => void)|null} single subscriber told about each new message */
        this._listener = null;
    }

    /**
     * Register one function to hear about every message added here, whatever the source
     * (live message, reaction, join, a message replayed after an outage). Pass anything that is
     * not a function to remove it. If the function throws, the message is still stored.
     * @param {((cursor: number) => void)|null} fn
     */
    setOnPush(fn) {
        this._listener = typeof fn === "function" ? fn : null;
    }

    /** Number of the most recent message ever added (0 when none has been). */
    cursor() {
        return this._globalCursor;
    }

    /**
     * Store a message under its conversation, stamp it with the next number, then trim that
     * conversation by size and age.
     * @param {string} threadId
     * @param {object} message - normalized message; gets a `_cursor` property written onto it
     */
    push(threadId, message) {
        let slot = this._threads.get(threadId);
        if (slot === undefined) {
            slot = { items: [], touched: Date.now() };
            this._threads.set(threadId, slot);
        }
        this._globalCursor += 1;
        const stamp = this._globalCursor;
        message._cursor = stamp;
        slot.items.push(message);
        slot.touched = Date.now();
        this._trim(threadId, slot);
        this._notify(stamp);
    }

    /**
     * True when the conversation currently holds a message with this id
     * (checked before feeding replayed messages, to avoid duplicates).
     * @param {string} threadId
     * @param {string|number} id
     * @returns {boolean}
     */
    has(threadId, id) {
        return this.find(threadId, id) !== null;
    }

    /**
     * The stored message with this id in the conversation, or null.
     * zalo_add_reaction uses it to look up a message's cliMsgId.
     * @param {string} threadId
     * @param {string|number} id
     * @returns {object|null}
     */
    find(threadId, id) {
        if (id === null || id === undefined) return null;
        const slot = this._threads.get(threadId);
        if (!slot) return null;
        const wanted = String(id);
        for (const item of slot.items) {
            if (sameId(item, wanted)) return item;
        }
        return null;
    }

    /**
     * Messages numbered above `since`, oldest first, at most `maxCount` of them.
     * Without a threadId every conversation is searched.
     * `cursor` in the result is the number of the last message returned, or `since` itself
     * when nothing was returned; `hasMore` says whether more were waiting past the limit.
     * Entries saying a message was taken back are left out unless `recalls` is set (see recalls.js).
     * @param {string} [threadId]
     * @param {number} [since=0] - exclusive lower bound
     * @param {number} [maxCount=20]
     * @param {{ recalls?: boolean }} [opts]
     * @returns {{ messages: Array, cursor: number, hasMore: boolean }}
     */
    read(threadId, since = 0, maxCount = 20, { recalls = false } = {}) {
        let slots;
        if (threadId) {
            const one = this._threads.get(threadId);
            slots = one ? [one] : [];
        } else {
            slots = [...this._threads.values()];
        }

        const wanted = (item) => item._cursor > since && (recalls || item.type !== UNDO_TYPE);
        const fresh = slots.flatMap((slot) => slot.items.filter(wanted));
        fresh.sort((left, right) => left._cursor - right._cursor);

        const page = fresh.slice(0, maxCount);
        const last = page.at(-1);
        return {
            messages: page,
            cursor: last ? last._cursor : since,
            hasMore: fresh.length > maxCount,
        };
    }

    /**
     * Forget every message numbered at or below `cursor`, in all conversations.
     * Conversations left empty stay registered (getStats skips them).
     * @param {number} cursor
     * @returns {number} how many messages were dropped
     */
    markRead(cursor) {
        let dropped = 0;
        for (const slot of this._threads.values()) {
            const remaining = slot.items.filter((item) => item._cursor > cursor);
            dropped += slot.items.length - remaining.length;
            slot.items = remaining;
        }
        return dropped;
    }

    /**
     * One summary row per conversation that still holds messages, in the order the
     * conversations first appeared. `unread` counts messages numbered above `readCursor`.
     * @param {number} [readCursor=0]
     * @returns {Array<{ threadId: string, unread: number, total: number, lastActivity: number }>}
     */
    getStats(readCursor = 0) {
        const rows = [];
        this._threads.forEach((slot, threadId) => {
            const items = slot.items.filter((item) => item.type !== UNDO_TYPE);
            const total = items.length;
            if (total === 0) return;
            let unread = 0;
            for (const item of items) {
                if (item._cursor > readCursor) unread += 1;
            }
            rows.push({ threadId, unread, total, lastActivity: slot.touched });
        });
        return rows;
    }

    /**
     * The `threadType` carried by the oldest stored message of a conversation, or null when
     * the conversation is unknown, empty, or that message has no type.
     * @param {string} threadId
     * @returns {string|null}
     */
    getThreadType(threadId) {
        const oldest = this._threads.get(threadId)?.items[0];
        return oldest?.threadType ?? null;
    }

    /** Apply the age and size limits to one conversation; drop the conversation if it empties. */
    _trim(threadId, slot) {
        const now = Date.now();
        // A message with a missing or bad timestamp fails this test and is dropped too.
        let items = slot.items.filter((item) => now - item.timestamp < this._maxAge);
        const excess = items.length - this._maxSize;
        if (excess > 0) items = items.slice(excess);
        slot.items = items;
        if (items.length === 0) this._threads.delete(threadId);
    }

    /** Tell the subscriber, if any, about a new message; its errors are logged, never rethrown. */
    _notify(stamp) {
        const listener = this._listener;
        if (!listener) return;
        try {
            listener(stamp);
        } catch (e) {
            console.error("[message-buffer] onPush listener threw:", e?.message || e);
        }
    }
}
