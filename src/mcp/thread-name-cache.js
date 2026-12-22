/**
 * Names of the account's conversations, kept in memory: threadId → {name, type, memberCount}.
 * Filled at start-up from the full group and friend lists, then patched by live events
 * and on-demand lookups. Search ignores Vietnamese accents and letter case.
 */

const LOG = "[thread-name-cache]";
const GROUP_BATCH = 50;
const PLACEHOLDER = "?";

/**
 * Fold a name for accent-free comparison: decompose, drop combining marks, map đ/Đ to d,
 * then lowercase.
 * @param {string} text
 * @returns {string}
 */
function fold(text) {
    const bare = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return bare.replace(/[đĐ]/g, (ch) => (ch === "đ" ? "d" : "D")).toLowerCase();
}

/**
 * A promise that rejects with "timeout" after `ms`, plus the function that cancels it.
 * @param {number} ms
 */
function deadline(ms) {
    let handle;
    const promise = new Promise((_, reject) => {
        handle = setTimeout(() => reject(new Error("timeout")), ms);
    });
    return { promise, cancel: () => clearTimeout(handle) };
}

export class ThreadNameCache {
    constructor() {
        this._ready = false;
        /** @type {Map<string, { name: string, type: "group"|"dm", memberCount?: number }>} id → entry */
        this._cache = new Map();
        /** @type {Map<string, Promise<string|null>>} running group lookups; concurrent callers share one */
        this._inflight = new Map();
        /** @type {Map<string, number>} when a group lookup last failed (ms), for the back-off */
        this._failedAt = new Map();
    }

    /**
     * True when the group's real name is not known yet: no entry at all, or only the "?"
     * placeholder that `set()` puts in for an event without a name.
     * @param {string} threadId
     * @returns {boolean}
     */
    needsName(threadId) {
        const entry = this._cache.get(threadId);
        if (!entry || !entry.name) return true;
        return entry.name === PLACEHOLDER;
    }

    /**
     * Remember a group name carried by a live event (rename, being added to a group...).
     * Blank names are ignored.
     * @param {string} groupId
     * @param {string} name
     */
    noteGroupName(groupId, name) {
        const clean = String(name || "").trim();
        if (!groupId || clean === "") return;
        const key = String(groupId);
        this.set(key, { name: clean, type: "group" });
        this._failedAt.delete(key);
    }

    /**
     * Fetch a group's name from Zalo when the cache lacks it. The start-up load runs once, so
     * a group joined afterwards (or one in a start-up batch that failed) would otherwise show
     * as a bare id until the next restart. Settles with the name, or with null on failure,
     * timeout or when there is nothing to fetch; it never rejects. Concurrent calls for the
     * same group share one request, and a group whose lookup failed is left alone for
     * `retryMs` so that one broken group cannot trigger a Zalo call per message.
     * @param {object} api - zca-js API instance
     * @param {string} groupId
     * @param {{ timeoutMs?: number, retryMs?: number, now?: () => number }} [opts]
     * @returns {Promise<string|null>}
     */
    ensureGroupName(api, groupId, { timeoutMs = 4000, retryMs = 10 * 60 * 1000, now = Date.now } = {}) {
        const id = String(groupId || "");
        const canAsk = typeof api?.getGroupInfo === "function";
        if (id === "" || !canAsk || !this.needsName(id)) return Promise.resolve(this.getName(id));

        const running = this._inflight.get(id);
        if (running) return running;
        if (this._failedAt.has(id) && now() - this._failedAt.get(id) < retryMs) return Promise.resolve(null);

        const timer = deadline(timeoutMs);
        const ask = Promise.resolve().then(() => api.getGroupInfo(id));
        const job = Promise.race([ask, timer.promise])
            .then((reply) => this._storeLookedUpGroup(id, reply))
            .catch((err) => {
                this._failedAt.set(id, now());
                console.error(`${LOG} getGroupInfo ${id} failed: ${err?.message || err}`);
                return null;
            })
            .finally(() => {
                timer.cancel();
                this._inflight.delete(id);
            });
        this._inflight.set(id, job);
        return job;
    }

    /** Save the group found in a getGroupInfo reply; a reply without a name counts as a failure. */
    _storeLookedUpGroup(id, reply) {
        const group = reply?.gridInfoMap?.[id];
        const name = String(group?.name || "").trim();
        if (name === "") throw new Error("no name in the reply");
        const entry = { name, type: "group" };
        if (group.totalMember !== undefined) entry.memberCount = group.totalMember;
        this.set(id, entry);
        this._failedAt.delete(id);
        return name;
    }

    /**
     * Load every group and friend of the account from Zalo. Group details are requested
     * 50 ids at a time to stay clear of rate limits; a failing step is logged and skipped.
     * @param {object} api - zca-js API instance
     */
    async init(api) {
        const startedAt = Date.now();
        const groups = await this._loadGroups(api);
        const friends = await this._loadFriends(api);
        this._ready = true;
        const took = Date.now() - startedAt;
        console.error(`${LOG} Ready: ${groups} groups, ${friends} friends (${took}ms)`);
    }

    /** getAllGroups → ids → getGroupInfo per batch. Returns how many groups were stored. */
    async _loadGroups(api) {
        let stored = 0;
        let ids;
        try {
            const all = await api.getAllGroups();
            ids = Object.keys(all?.gridVerMap || {});
        } catch (e) {
            console.error(`${LOG} getAllGroups failed:`, e.message);
            return 0;
        }
        for (let offset = 0; offset < ids.length; offset += GROUP_BATCH) {
            try {
                const reply = await api.getGroupInfo(ids.slice(offset, offset + GROUP_BATCH));
                for (const [gid, g] of Object.entries(reply?.gridInfoMap || {})) {
                    this._cache.set(gid, {
                        name: g.name || PLACEHOLDER,
                        type: "group",
                        memberCount: g.totalMember || 0,
                    });
                    stored += 1;
                }
            } catch (e) {
                console.error(`${LOG} Batch getGroupInfo failed (offset ${offset}):`, e.message);
            }
        }
        return stored;
    }

    /** getAllFriends → one "dm" entry per friend with a userId. Returns how many were stored. */
    async _loadFriends(api) {
        let stored = 0;
        try {
            const reply = await api.getAllFriends();
            for (const friend of Array.isArray(reply) ? reply : []) {
                if (!friend.userId) continue;
                const name = friend.displayName || friend.zaloName || PLACEHOLDER;
                this._cache.set(friend.userId, { name, type: "dm" });
                stored += 1;
            }
        } catch (e) {
            console.error(`${LOG} getAllFriends failed:`, e.message);
        }
        return stored;
    }

    /**
     * The cached entry for a conversation, or null.
     * @param {string} threadId
     * @returns {{ name: string, type: "group"|"dm", memberCount?: number } | null}
     */
    get(threadId) {
        return this._cache.get(threadId) ?? null;
    }

    /**
     * The cached name of a conversation, or null.
     * @param {string} threadId
     * @returns {string | null}
     */
    getName(threadId) {
        const entry = this._cache.get(threadId);
        return (entry && entry.name) || null;
    }

    /**
     * Find conversations whose name contains `query`, ignoring accents and case.
     * Names starting with the query come first, the rest alphabetically.
     * @param {string} query - Search text
     * @param {"group"|"dm"|"all"} [type="all"] - Restrict to one kind
     * @param {number} [limit=10] - Max results
     * @returns {Array<{ threadId: string, name: string, type: "group"|"dm", memberCount?: number }>}
     */
    search(query, type = "all", limit = 10) {
        const needle = fold(query);
        const hits = [];
        for (const [threadId, entry] of this._cache) {
            if (type !== "all" && entry.type !== type) continue;
            const key = fold(entry.name);
            if (key.includes(needle)) hits.push({ key, item: { threadId, ...entry } });
        }
        const rank = (key) => (key.startsWith(needle) ? 0 : 1);
        hits.sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
        return hits.slice(0, limit).map((h) => h.item);
    }

    /**
     * Merge fields into a conversation's entry (a group rename, for example). A new entry
     * starts as a group named "?".
     * @param {string} threadId
     * @param {object} info - Fields to change: { name?, type?, memberCount? }
     */
    set(threadId, info) {
        const base = this._cache.get(threadId) || { name: PLACEHOLDER, type: "group" };
        this._cache.set(threadId, { ...base, ...info });
    }

    /** @returns {boolean} True once init() has finished */
    get ready() {
        return this._ready;
    }

    /** @returns {number} Number of cached conversations */
    get size() {
        return this._cache.size;
    }
}
