/**
 * `mcp start`: the Model Context Protocol server NAOTA (or a Claude client) keeps running for one Zalo account.
 *
 * It signs in, opens the stdio or HTTP transport, then holds the Zalo socket: live messages, reactions and
 * group events go into the in-memory buffer the tools read, every (re)connect replays recent history, and a
 * closed socket is followed by a fresh sign-in with a growing pause when closes come in quick succession.
 *
 * stdout is the JSON-RPC channel in stdio mode, so every diagnostic goes to stderr. NAOTA reads some of those
 * lines (the config line, the close line with its reconnect and rapid counters, the fatal reasons): their
 * wording is part of the interface.
 */

import { join } from "node:path";
import { autoLogin, clearSession, getApi, getOwnId, setSelfListen } from "../core/zalo-client.js";
import { CONFIG_DIR } from "../core/credentials.js";
import { GroupJoinLog, joinRecordsFromEvent, joinToBufferMessage } from "../mcp/group-joins.js";
import { joinRequestRecordsFromEvent, joinRequestToBufferMessage, pendingFromApi } from "../mcp/join-requests.js";
import { HistoryStore } from "../mcp/history-store.js";
import { createLivePush, pushTargetFromEnv } from "../mcp/live-push.js";
import { loadMCPConfig, parseDuration } from "../mcp/mcp-config.js";
import { createHTTPServer } from "../mcp/mcp-http-transport.js";
import { createMCPServer, SERVER_VERSION } from "../mcp/mcp-server.js";
import { registerTools } from "../mcp/mcp-tools.js";
import { autoDownloadMedia, isDownloadableMedia } from "../mcp/media-downloader.js";
import { MessageBuffer } from "../mcp/message-buffer.js";
import { normalizeMessage, toHistoryMessage } from "../mcp/message-normalize.js";
import { ZaloNotifier } from "../mcp/notifier.js";
import { normalizeReaction } from "../mcp/reactions.js";
import { normalizeUndo } from "../mcp/recalls.js";
import { reconnectDelay } from "../mcp/reconnect.js";
import { lastKnownBefore, reachedKnownPast } from "../mcp/replay-reach.js";
import { guardHandler, listenerErrorLogger, replayFeedFrom } from "../mcp/replay-feed.js";
import { HEARTBEAT_MS, SyncLog } from "../mcp/sync-log.js";
import { ThreadFilter } from "../mcp/thread-filter.js";
import { ThreadNameCache } from "../mcp/thread-name-cache.js";

// Close code of a second Zalo Web session taking the account: retrying would only fight it.
const SESSION_TAKEN = 3000;
// A socket that stayed up this long was healthy; its close resets the quick-close streak.
const HEALTHY_AFTER_MS = 60 * 1000;
// This many quick closes in a row almost always means another web session of the same account.
const RIVAL_SUSPECTED_AT = 3;
const SECOND_LOGIN_PAUSE_MS = 30000;
const PENDING_LIST_TIMEOUT_MS = 8000;
// At most this many unnamed groups from one replay get their name looked up before the feed.
const NAME_LOOKUPS_PER_REPLAY = 30;

const say = (...parts) => console.error(...parts);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Log the reason, then end the process: these failures leave nothing worth serving. */
function giveUp(...parts) {
    say(...parts);
    process.exit(1);
}

/** Buffer, filter and the on-disk stores, sized from the `limits` block of the MCP config. */
function buildStores(config) {
    const limits = config.limits;
    const buffer = new MessageBuffer(limits?.bufferMaxSize ?? 500, parseDuration(limits?.bufferMaxAge ?? "2h"));
    const filter = new ThreadFilter(config);
    // Old messages replayed at each connect plus every live one; on disk, so an update does not empty it.
    const historyStore = new HistoryStore(limits?.historyMaxPerThread ?? 2000, {
        filePath: join(CONFIG_DIR, "history.jsonl"),
        keepDays: limits?.historyKeepDays ?? 30,
    });
    // Remembers when the socket was down, so a read can warn that a span may be missing.
    const syncLog = new SyncLog(join(CONFIG_DIR, "sync-state.json"));
    const replay = {
        pages: limits?.historyBackfillPages ?? 5,
        pageTimeoutMs: parseDuration(limits?.historyBackfillPageTimeout ?? "8s"),
    };
    // Zalo announces joins only while they happen, hence a log of its own.
    const joinLog = new GroupJoinLog(join(CONFIG_DIR, "group-joins.jsonl"), limits?.groupJoinsMax ?? 5000);
    return { buffer, filter, historyStore, syncLog, joinLog, replay };
}

/**
 * Ask the socket for one page of old messages of a thread type and wait for the answer.
 * Resolves with the page (an array, possibly empty), or null when the request failed or timed out.
 */
function requestOldPage(listener, threadType, cursor, timeoutMs) {
    return new Promise((settle) => {
        let timer = null;
        const finish = (value) => {
            clearTimeout(timer);
            listener.removeListener("old_messages", onPage);
            settle(value);
        };
        // Pages of the other thread type can arrive on the same event: they are not ours.
        const onPage = (messages, type) => {
            if (type === threadType) finish(Array.isArray(messages) ? messages : []);
        };
        timer = setTimeout(() => finish(null), timeoutMs);
        listener.on("old_messages", onPage);
        try {
            listener.requestOldMessages(threadType, cursor);
        } catch {
            finish(null);
        }
    });
}

/** The stderr line summing up one replay. */
function replaySummary(dm, group, threadCount, gap, recovered) {
    let line =
        `[mcp] History backfill: ${dm.ingested} DM + ${group.ingested} group message(s) across ` +
        `${threadCount} thread(s)`;
    if (gap) {
        const seconds = Math.round((gap.to - gap.from) / 1000);
        const coverage = gap.recovered ? "covered" : "NOT fully covered";
        line += `; outage of ${seconds}s ${coverage}, ${recovered} message(s) recovered to the live feed`;
    } else if (recovered) {
        line += `; ${recovered} message(s) from a short drop put into the live feed`;
    }
    return line;
}

async function runServer(opts) {
    // The preAction hook skips "mcp", so the sign-in happens here, quietly (stdout may be JSON-RPC).
    // Events this account caused are wanted too: zca-js would otherwise drop a join where WE added the
    // member. Own chat messages are kept apart below with isSelf.
    setSelfListen(true);
    try {
        await autoLogin(true);
    } catch (e) {
        giveUp("[mcp] Auto-login failed:", e.message);
    }

    // --config is accepted but not read yet: the default config file is always used.
    const config = loadMCPConfig();
    say("[mcp] Config loaded:", JSON.stringify(config.limits));

    const { buffer, filter, historyStore, syncLog, joinLog, replay } = buildStores(config);
    const keepOwn = opts.self !== false;

    // Group and friend names, so tools can show a name instead of a bare id.
    const nameCache = new ThreadNameCache();
    try {
        await nameCache.init(getApi());
    } catch (e) {
        say("[mcp] Thread name cache init failed (non-fatal):", e.message);
    }

    let httpServer = null;
    try {
        if (!opts.http) {
            await createMCPServer(getApi(), buffer, filter, config, nameCache, historyStore, joinLog, syncLog);
        } else {
            const port = Number(opts.http);
            const portOk = Number.isInteger(port) && port >= 1 && port <= 65535;
            if (!portOk) giveUp(`[mcp] Invalid port: ${opts.http}. Must be 1-65535.`);
            const deps = { api: getApi(), buffer, filter, config, nameCache, historyStore, joinLog, syncLog };
            const bearer = opts.auth?.trim() || null;
            httpServer = createHTTPServer(registerTools, deps, port, bearer, opts.host || "127.0.0.1");
            say(`[mcp] HTTP server started on port ${port}`);
        }
    } catch (e) {
        giveUp("[mcp] Failed to start MCP server:", e.message);
    }

    // Posts to a Zalo group while no agent is around to answer.
    const notifier = new ZaloNotifier(getApi(), config);

    const link = {
        up: false, // the Zalo socket is connected right now
        connectedAt: 0, // when the current connection came up, 0 while down
        droppedAt: null, // last time this process saw the socket go down, however briefly
        reconnects: 0,
        quickCloses: 0, // closes in a row that came before a connection turned healthy
        rivalWarned: false,
        owedSince: null, // start of what a replay that never finished still owes the live feed
        replayRun: 0, // bumped at each connect; an older replay still running stops at its next check
        stopping: false,
    };
    const reportListenerError = listenerErrorLogger();

    // Live push: tell the consumer at once when the buffer changes or the socket goes up or down, instead of
    // leaving it to poll. Only active when NAOTA_ZALO_PUSH_URL is set (see live-push.js).
    const livePush = createLivePush({
        target: pushTargetFromEnv(),
        version: SERVER_VERSION,
        state: () => ({ cursor: buffer.cursor(), connected: link.up }),
    });
    if (livePush.enabled) {
        buffer.setOnPush(() => livePush.notify("messages"));
        say("[mcp] Live push on: the consumer is told when a message arrives");
    }

    /**
     * Replay old messages of one thread type (0 = direct, 1 = group) page by page into the history store.
     * Zalo answers such requests only in the sync window right after a connect, never later on a live socket.
     * @returns {Promise<{ingested: number, oldestTs: number|null, exhausted: boolean, raws: Array}|null>} null
     *   when a newer connect took over. `exhausted`: Zalo had nothing older left, unlike stopping at the page cap
     *   or on a timeout. `raws`: the replayed messages, for the outage feed.
     */
    async function replayType(api, threadType, run) {
        const result = { ingested: 0, oldestTs: null, exhausted: false, raws: [] };
        let cursor = null;
        for (let page = 0; page < replay.pages; page++) {
            if (run !== link.replayRun) return null;
            const batch = await requestOldPage(api.listener, threadType, cursor, replay.pageTimeoutMs);
            if (run !== link.replayRun) return null;
            // null: no answer, so how far back the replay reached stays unknown.
            if (batch === null) break;
            if (batch.length === 0) {
                result.exhausted = true;
                break;
            }
            // A page mixes every thread of this type.
            const perThread = new Map();
            for (const item of batch) {
                const entry = toHistoryMessage(item);
                if (!entry.threadId || !entry.msgId) continue;
                const list = perThread.get(entry.threadId) ?? [];
                list.push(entry);
                perThread.set(entry.threadId, list);
                const ts = entry.timestamp;
                if (Number.isFinite(ts) && (result.oldestTs === null || ts < result.oldestTs)) result.oldestTs = ts;
                result.raws.push(item);
            }
            perThread.forEach((list, threadId) => {
                result.ingested += historyStore.ingest(threadId, list);
            });
            // The next page starts after the last message of this one, whatever its thread.
            const tail = batch[batch.length - 1]?.data;
            const nextCursor = tail?.actionId || tail?.msgId;
            if (!nextCursor || String(nextCursor) === String(cursor)) {
                result.exhausted = true;
                break;
            }
            cursor = nextCursor;
        }
        return result;
    }

    /**
     * Put replayed messages sent since `since` into the live feed, oldest first, flagged `recovered: true`, with
     * the same filters as a live message and skipping what the feed already holds. Without this a poller of
     * zalo_get_messages (the NAOTA inbox) never saw what arrived while the socket was down.
     * @returns {number} how many were added
     */
    function feedMissed(raws, since) {
        const missed = raws
            .map((item) => ({ item, ts: Number(item?.data?.ts) }))
            .filter(({ item, ts }) => Number.isFinite(ts) && ts >= since && (keepOwn || !item.isSelf))
            .sort((a, b) => a.ts - b.ts);
        let added = 0;
        for (const { item, ts } of missed) {
            let msg;
            try {
                msg = normalizeMessage(item, ts);
            } catch {
                continue;
            }
            const wanted =
                msg.threadId &&
                filter.shouldWatch(msg.threadId, msg.threadType) &&
                filter.shouldKeep(msg) &&
                !buffer.has(msg.threadId, msg.id);
            if (!wanted) continue;
            msg.recovered = true;
            buffer.push(msg.threadId, msg);
            added++;
        }
        return added;
    }

    /**
     * Seed history from the replay of the connection that just came up. A newer connect bumps the run number,
     * so its own sync window is always used; an older run notices and stops. Direct chats first, then groups,
     * one after the other so their old_messages answers cannot mix. Failures here are only logged.
     */
    async function replayAfterConnect(api) {
        const run = ++link.replayRun;
        const gap = syncLog.currentGap();
        // Any reconnect feeds the live buffer, not only one long enough to be recorded as a gap.
        const fresh = replayFeedFrom({ gapFrom: gap ? gap.from : null, lastDropAt: link.droppedAt });
        // When an earlier replay was cut short, this one has to reach back as far as that one did.
        const since =
            link.owedSince === null || fresh === null ? (fresh ?? link.owedSince) : Math.min(fresh, link.owedSince);
        link.owedSince = since;
        const connectedAt = syncLog.connectedAt;
        // Taken before the replay adds to the store: the last messages known from before the outage.
        const known = since !== null && {
            dm: lastKnownBefore(historyStore.threads(), "dm", since),
            group: lastKnownBefore(historyStore.threads(), "group", since),
        };
        try {
            const dm = await replayType(api, 0, run);
            const group = await replayType(api, 1, run);
            if (run !== link.replayRun || !dm || !group) return;
            // Name the groups the replay brought that the cache does not know yet, so a recovered message from
            // a new group is not filed under a bare id. Parallel, each lookup bounded by its own timeout.
            const groupIds = new Set(group.raws.map((item) => String(item?.threadId || "")));
            const unnamed = [...groupIds]
                .filter((id) => id && nameCache.needsName(id))
                .slice(0, NAME_LOOKUPS_PER_REPLAY);
            await Promise.all(unnamed.map((id) => nameCache.ensureGroupName(api, id)));
            // Even when the socket dropped meanwhile: these messages are here, and the next replay may not bring
            // them again. The buffer skips what it already holds. Only then is the outage marked as covered.
            const recovered = since === null ? 0 : feedMissed(dm.raws.concat(group.raws), since);
            // "Nothing older" without reaching a message we already had: Zalo did not replay all of it.
            if (known && !reachedKnownPast(dm, known.dm)) dm.exhausted = false;
            if (known && !reachedKnownPast(group, known.group)) group.exhausted = false;
            syncLog.onBackfill({ dm, group }, { connectedAt, since });
            if (run !== link.replayRun) return;
            link.owedSince = null;
            say(replaySummary(dm, group, historyStore.threadIds().length, gap, recovered));
        } catch (e) {
            say("[mcp] History backfill failed (non-fatal):", e.message);
        }
    }

    /**
     * Join requests into the live feed. The event has uids only; names come from the pending list when this
     * account may read it (admins), otherwise the entry goes without a name.
     */
    async function feedJoinRequests(api, requests) {
        const groupId = requests[0].groupId;
        if (!filter.shouldWatch(groupId, "group")) return;
        const nameOf = new Map();
        const deadline = new Promise((_, fail) =>
            setTimeout(() => fail(new Error("timeout")), PENDING_LIST_TIMEOUT_MS),
        );
        try {
            const pending = await Promise.race([api.getPendingGroupMembers(groupId), deadline]);
            for (const person of pendingFromApi(pending).requests) nameOf.set(person.userId, person.name);
        } catch (e) {
            say(`[mcp] pending list for ${groupId} unavailable: ${e.message}`);
        }
        for (const rec of requests)
            buffer.push(groupId, joinRequestToBufferMessage(rec, nameOf.get(rec.userId) || null));
        say(`[mcp] ${requests.length} join request(s) for group ${groupId}`);
    }

    const onMessage = (api) => (msg) => {
        // History first: it keeps everything, own messages included, with Zalo's own timestamps.
        try {
            const entry = toHistoryMessage(msg);
            if (entry.threadId && entry.msgId) historyStore.ingest(entry.threadId, [entry]);
        } catch {
            // a history problem must not cost the live feed this message
        }
        // Own messages (typed on the phone by the owner or staff, or an agent's reply) stay in the feed with
        // isSelf: true, so the NAOTA inbox shows replies made by hand. --no-self leaves them out.
        if (msg.isSelf && !keepOwn) return;
        const item = normalizeMessage(msg);
        if (!filter.shouldWatch(item.threadId, item.threadType)) return;
        // Stickers, system notices, lone emoji and similar noise.
        if (!filter.shouldKeep(item)) return;

        const deliver = () => {
            // Images, audio, video from others are saved in the background.
            if (!item.isSelf && item.attachment?.url && isDownloadableMedia(item.type)) {
                autoDownloadMedia(item, {
                    downloadDir: config.media?.downloadDir || undefined,
                    threadName: nameCache.get(item.threadId)?.name || null,
                });
            }
            buffer.push(item.threadId, item);
            if (!item.isSelf) notifier.onMessage(item);
            say(`[mcp] Buffered ${item.threadType} msg from ${item.threadId}`);
        };

        // A group joined after start-up has no name yet: fetch it first (once per group, a few seconds at
        // most), so whoever reads this message already finds the name in zalo_list_threads.
        if (item.threadType === "group" && nameCache.needsName(item.threadId)) {
            void nameCache.ensureGroupName(api, item.threadId).then(guardHandler("message", deliver));
        } else {
            deliver();
        }
    };

    // Emoji reactions come as their own event. They enter the feed as `type: "reaction"` entries that point at
    // the message reacted to, so the consumer decides whether one needs an answer. Nobody is notified.
    const onReaction = (reaction) => {
        if (reaction?.isSelf && !keepOwn) return;
        let entry;
        try {
            entry = normalizeReaction(reaction);
        } catch (e) {
            say("[mcp] reaction parse failed:", e.message);
            return;
        }
        if (!entry?.threadId || !filter.shouldWatch(entry.threadId, entry.threadType)) return;
        buffer.push(entry.threadId, entry);
        say(`[mcp] Buffered reaction in ${entry.threadType} ${entry.threadId}`);
    };

    // A message taken back comes as its own event too; only a reader that asked for recalls is shown it.
    const onUndo = (undo) => {
        if (undo?.isSelf && !keepOwn) return;
        const entry = normalizeUndo(undo);
        if (!entry?.threadId || !filter.shouldWatch(entry.threadId, entry.threadType)) return;
        buffer.push(entry.threadId, entry);
        say(`[mcp] Buffered recall in ${entry.threadType} ${entry.threadId}`);
    };

    const onGroupEvent = (api) => (event) => {
        // Most group events carry the current group name: catches renames and groups this account was added to.
        nameCache.noteGroupName(event?.data?.groupId || event?.threadId, event?.data?.groupName);
        const requests = joinRequestRecordsFromEvent(event);
        if (requests.length > 0) {
            void feedJoinRequests(api, requests);
            return;
        }
        let joined;
        try {
            joined = joinRecordsFromEvent(event, getOwnId());
        } catch (e) {
            say("[mcp] group_event parse failed:", e.message);
            return;
        }
        if (joined.length === 0) return;
        joinLog.add(joined);
        const groupId = joined[0].groupId;
        if (!filter.shouldWatch(groupId, "group")) return;
        for (const rec of joined) buffer.push(rec.groupId, joinToBufferMessage(rec));
        say(`[mcp] ${joined.length} member(s) joined group ${groupId}`);
    };

    const onConnected = (api) => () => {
        if (link.reconnects > 0) say(`[mcp] Reconnected (#${link.reconnects})`);
        link.connectedAt = Date.now();
        link.up = true;
        livePush.notify("connected");
        syncLog.onConnected();
        // Only now, inside the sync window, does Zalo replay old messages.
        replayAfterConnect(api);
    };

    // Both a disconnect and a close mean the socket is down for now.
    const markDown = () => {
        link.droppedAt = Date.now();
        link.up = false;
        livePush.notify("disconnected");
        syncLog.onDisconnected();
    };

    // Two attempts: right away (after the backoff pause), then once more after a fixed pause.
    async function signInAgain() {
        for (let attempt = 1; ; attempt++) {
            try {
                clearSession();
                await autoLogin(true);
                if (attempt === 1) say("[mcp] Re-login successful. Restarting listener...");
                listenOn(getApi());
                if (attempt > 1) say("[mcp] Re-login successful on retry.");
                return;
            } catch (e) {
                if (attempt > 1) {
                    giveUp(`[mcp] Re-login retry failed: ${e.message}. Exiting.`);
                    return;
                }
                say(`[mcp] Re-login failed: ${e.message}. Retrying in 30s...`);
                await sleep(SECOND_LOGIN_PAUSE_MS);
            }
        }
    }

    async function onClosed(code) {
        markDown();
        // Ctrl+C stops the listener, which closes the socket too: no sign-in then.
        if (link.stopping) return;
        if (code === SESSION_TAKEN) {
            giveUp("[mcp] Duplicate Zalo Web session detected. Exiting.");
            return;
        }
        link.reconnects++;

        // When another Zalo web session keeps evicting this one, each connection dies soon after it comes up,
        // with a plain 1000 close rather than the 3000 duplicate code. Quick closes in a row stretch the pause
        // exponentially; there is no final give-up, so things recover once the rival session is gone.
        const lastedMs = link.connectedAt ? Date.now() - link.connectedAt : 0;
        const wasHealthy = link.connectedAt !== 0 && lastedMs >= HEALTHY_AFTER_MS;
        link.connectedAt = 0;
        if (wasHealthy) {
            link.quickCloses = 0;
            link.rivalWarned = false;
        } else {
            link.quickCloses++;
        }
        const pauseMs = reconnectDelay(link.quickCloses);

        if (link.quickCloses >= RIVAL_SUSPECTED_AT && !link.rivalWarned) {
            link.rivalWarned = true;
            say(
                `[mcp] Rapid reconnects (code ${code}) — another Zalo web session is likely active. ` +
                    "Run only ONE Claude client's Zalo MCP server at a time (Claude Code OR the desktop app); " +
                    "the native Zalo app is fine. Backing off to avoid an eviction loop.",
            );
        }
        // NAOTA parses "(reconnect #R, rapid #K)" out of this line to spot a rival session.
        const counters = `(reconnect #${link.reconnects}, rapid #${link.quickCloses})`;
        say(`[mcp] Connection closed (code: ${code}). Re-login in ${Math.round(pauseMs / 1000)}s... ${counters}`);
        await sleep(pauseMs);
        await signInAgain();
    }

    /** Hook every handler onto this api's listener and start it. Each re-login brings a new api. */
    function listenOn(api) {
        const bus = api.listener;
        // guardHandler keeps a throw local to its event: zca-js emits a frame's messages in a loop, so an escaping
        // error would drop the rest of the frame. The failed message is still in the history.
        bus.on("message", guardHandler("message", onMessage(api)));
        bus.on("reaction", guardHandler("reaction", onReaction));
        bus.on("undo", guardHandler("recall", onUndo));
        bus.on("group_event", guardHandler("group event", onGroupEvent(api)));
        bus.on("connected", onConnected(api));
        bus.on("disconnected", (code) => {
            markDown();
            if (!link.stopping) say(`[mcp] Disconnected (code: ${code}). Auto-retrying...`);
        });
        bus.on("closed", onClosed);
        // zca-js also reports here frames it could not decode and handlers that threw, i.e. messages that never
        // reached the buffer. Logged, rate-limited, since a dying socket repeats itself.
        bus.on("error", (err) => reportListenerError(err));
        bus.start({ retryOnClose: true });
    }

    try {
        listenOn(getApi());
        // A heartbeat on disk: after a kill (an update, a crash) the next start knows since when it was deaf.
        const beat = () => {
            if (syncLog.dueHeartbeat()) syncLog.heartbeat();
        };
        setInterval(beat, Math.min(15000, HEARTBEAT_MS)).unref();
        say("[mcp] Zalo listener started. MCP server ready.");
        // Lets the consumer know this process pushes, so it can drop its polling timer for the account.
        livePush.notify("ready");
    } catch (e) {
        giveUp("[mcp] Failed to start listener:", e.message);
    }

    process.once("SIGINT", () => {
        link.stopping = true;
        try {
            getApi().listener.stop();
        } catch {
            // already stopped or never signed in
        }
        notifier?.destroy();
        livePush.stop();
        httpServer?.close();
        process.exit(0);
    });

    // The transport keeps serving; this promise never settles.
    await new Promise(() => {});
}

export function registerMCPCommands(program) {
    const mcp = program.command("mcp").description("Model Context Protocol server that lets AI agents use Zalo");

    mcp.command("start")
        .description("Run the MCP server over stdio, or over HTTP with --http")
        .option("--config <path>", "Path of the config file (default: ~/.zalo-agent-cli/mcp-config.json)")
        .option("--http <port>", "Serve over HTTP on this port instead of stdio")
        .option("--auth <token>", "Bearer token HTTP clients must send (with --http only)")
        .option("--host <address>", "Address the HTTP server binds to (default: 127.0.0.1, with --http only)")
        .option("--no-self", "Leave this account's own messages out of the live feed (the pre-1.3.0 behaviour)")
        .action((opts) => runServer(opts));
}
