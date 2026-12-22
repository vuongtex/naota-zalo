/**
 * Characterization of every zalo_* tool handler: what each returns and which calls it makes on the
 * zca-js api and on the stores, for ordinary inputs and for the error paths. NAOTA parses these
 * results, so the recorded snapshot (mcp-tools.contract.snapshot.json) must not move.
 * Regenerate only on purpose: UPDATE_SNAPSHOT=1 node --test src/mcp/mcp-tools.contract.test.js
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { __setSessionForTests, clearSession } from "../core/zalo-client.js";
import { registerTools } from "./mcp-tools.js";
import { OUTBOX_DIR } from "../core/send-files.js";

const SNAPSHOT = join(dirname(fileURLToPath(import.meta.url)), "mcp-tools.contract.snapshot.json");

/** Deep copy that keeps `undefined` visible in the snapshot. */
function plain(v) {
    return JSON.parse(JSON.stringify(v, (_k, x) => (x === undefined ? "<undefined>" : x)));
}

/** Build a world of fakes that log every call into `log`. */
function world(log, { cacheReady = true, withStores = true } = {}) {
    const note = (who, name, args) => log.push([who, name, ...plain(args)]);
    const bufMessages = [
        { id: "b1", cliMsgId: "c1", threadId: "g1", senderId: "u1", text: "hi", type: "text", timestamp: 100 },
        {
            id: "b2",
            cliMsgId: "c2",
            threadId: "d1",
            senderId: "u2",
            text: "[photo]",
            type: "photo",
            timestamp: 200,
            attachment: { type: "photo", url: "https://x/p.jpg", description: null, localPath: "/tmp/p.jpg" },
        },
        { id: "b3", cliMsgId: "c3", threadId: "d1", senderId: "u2", text: "x", type: "file", timestamp: 300 },
    ];
    const buffer = {
        read: (threadId, since, limit) => {
            note("buffer", "read", [threadId, since, limit]);
            const list = bufMessages.filter((m) => !threadId || m.threadId === threadId).map((m) => ({ ...m }));
            return { messages: list, cursor: 7, hasMore: false };
        },
        getStats: (n) => {
            note("buffer", "getStats", [n]);
            return [
                { threadId: "g1", unread: 2 },
                { threadId: "d1", unread: 1 },
                { threadId: "q9", unread: 0 },
            ];
        },
        getThreadType: (id) => ({ g1: "group", d1: "dm" })[id],
        markRead: (c) => {
            note("buffer", "markRead", [c]);
            return 3;
        },
        find: (t, id) => bufMessages.find((m) => m.threadId === t && m.id === id) || null,
    };
    const names = {
        g1: { name: "Nhom A", memberCount: 12 },
        d1: { name: "Lan" },
        q9: { name: "?" },
    };
    const nameCache = {
        ready: cacheReady,
        get: (id) => names[id],
        search: (q, type, limit) => {
            note("nameCache", "search", [q, type, limit]);
            return [{ threadId: "g1", name: "Nhom A", type: "group", score: 1 }];
        },
    };
    const hist = [
        { msgId: "h1", cliMsgId: "hc1", threadId: "g1", senderId: "u1", text: "old", type: "text", timestamp: 50 },
        { msgId: "h2", cliMsgId: null, threadId: "g1", senderId: "u1", text: "nocli", type: "text", timestamp: 60 },
        { msgId: "h3", cliMsgId: "hc3", threadId: "g1", senderId: "u1", text: "", type: "photo", timestamp: 70 },
    ];
    const historyStore = {
        query: (opts) => {
            note("history", "query", [opts]);
            return { messages: hist.slice(0, 2).map((m) => ({ ...m })), cursor: "h1", hasMore: opts.limit < 3 };
        },
        find: (t, id) => hist.find((m) => m.threadId === t && m.msgId === String(id)) || null,
    };
    const joinLog = {
        query: (opts) => {
            note("joins", "query", [opts]);
            return {
                total: 5,
                joins: [
                    {
                        groupId: "g1",
                        groupName: "",
                        userId: "u5",
                        userName: "Hoa",
                        addedBy: null,
                        addedByMe: false,
                        time: 1700000000000,
                    },
                    {
                        groupId: "g7",
                        groupName: "Saved",
                        userId: "u6",
                        userName: "Binh",
                        addedBy: "u1",
                        addedByMe: true,
                        time: 1700000500000,
                    },
                    {
                        groupId: "g8",
                        userId: "u7",
                        userName: null,
                        addedBy: null,
                        addedByMe: false,
                        time: 1700000900000,
                    },
                ],
            };
        },
    };
    const syncLog = {
        status: (from, to) => {
            note("sync", "status", [from, to]);
            return { complete: true, from, to };
        },
    };
    return {
        buffer,
        nameCache,
        historyStore: withStores ? historyStore : undefined,
        joinLog: withStores ? joinLog : undefined,
        syncLog: withStores ? syncLog : undefined,
    };
}

function fakeApi(log, tag = "api", { fail = null } = {}) {
    const call =
        (name, ret) =>
        async (...args) => {
            log.push([tag, name, ...plain(args)]);
            if (fail === name) throw new Error(`${name} failed`);
            return typeof ret === "function" ? ret(...args) : ret;
        };
    return {
        sendMessage: call("sendMessage", { message: { msgId: 111 } }),
        sendTypingEvent: call("sendTypingEvent", { status: 0 }),
        addReaction: call("addReaction", { msgIds: [1] }),
        getPendingGroupMembers: call("getPendingGroupMembers", {
            time: "1700",
            users: [
                { uid: "p1", dpn: "Mai", avatar: "a.png" },
                { uid: "", dpn: "ghost" },
                { uid: 22, dpn: null },
            ],
        }),
        reviewPendingMemberRequest: call("reviewPendingMemberRequest", { p1: 0, p2: 178, p3: 999 }),
        getLabels: call("getLabels", {
            labelData: [
                {
                    id: 1,
                    text: "Khach",
                    textKey: "k",
                    conversations: ["g1", "d1"],
                    color: "#f00",
                    emoji: "",
                    offset: 0,
                },
            ],
            version: 4,
            lastUpdateTime: 9,
        }),
    };
}

/** [label, options for world(), config, tool name, args, api options, logged-in api?] */
const CASES = [
    ["get_messages all", {}, {}, "zalo_get_messages", { since: 0, limit: 20 }],
    ["get_messages one thread", {}, {}, "zalo_get_messages", { threadId: "d1", since: 4, limit: 5 }],
    ["get_messages no stores", { withStores: false }, {}, "zalo_get_messages", { since: 0, limit: 20 }],
    ["send plain", {}, {}, "zalo_send_message", { threadId: "d1", text: "hello", threadType: 0 }],
    [
        "send styles partly kept",
        {},
        {},
        "zalo_send_message",
        {
            threadId: "g1",
            text: "abcdef",
            threadType: 1,
            styles: [
                { start: 0, len: 2, st: "b" },
                { start: 4, len: 9, st: "i" },
            ],
        },
    ],
    [
        "send styles all dropped",
        {},
        {},
        "zalo_send_message",
        { threadId: "g1", text: "ab", threadType: 1, styles: [{ start: 1, len: 5, st: "u" }] },
    ],
    [
        "send quote from history",
        {},
        {},
        "zalo_send_message",
        { threadId: "g1", text: "re", threadType: 1, replyToMsgId: "h1" },
    ],
    [
        "send quote from buffer with styles",
        {},
        {},
        "zalo_send_message",
        { threadId: "g1", text: "reply", threadType: 1, replyToMsgId: "b1", styles: [{ start: 0, len: 1, st: "b" }] },
    ],
    [
        "send quote unknown",
        {},
        {},
        "zalo_send_message",
        { threadId: "g1", text: "re", threadType: 1, replyToMsgId: "zz" },
    ],
    [
        "send quote no cli",
        {},
        {},
        "zalo_send_message",
        { threadId: "g1", text: "re", threadType: 1, replyToMsgId: "h2" },
    ],
    [
        "send quote not text",
        {},
        {},
        "zalo_send_message",
        { threadId: "g1", text: "re", threadType: 1, replyToMsgId: "h3" },
    ],
    [
        "send api error",
        {},
        {},
        "zalo_send_message",
        { threadId: "d1", text: "x", threadType: 0 },
        { fail: "sendMessage" },
    ],
    ["send via live session", {}, {}, "zalo_send_message", { threadId: "d1", text: "live", threadType: 0 }, {}, true],
    ["typing", {}, {}, "zalo_send_typing", { threadId: "d1", threadType: 0 }],
    ["typing error", {}, {}, "zalo_send_typing", { threadId: "g1", threadType: 1 }, { fail: "sendTypingEvent" }],
    [
        "send file outside outbox",
        {},
        {},
        "zalo_send_file",
        { threadId: "d1", paths: [join(tmpdir(), "nope-outside.pdf")], caption: "", threadType: 0 },
    ],
    [
        "react with given cli",
        {},
        {},
        "zalo_add_reaction",
        { threadId: "g1", msgId: "b1", reaction: "heart", cliMsgId: "9", threadType: 1 },
    ],
    [
        "react lookup buffer",
        {},
        {},
        "zalo_add_reaction",
        { threadId: "g1", msgId: "b1", reaction: "like", threadType: 1 },
    ],
    [
        "react lookup history",
        {},
        {},
        "zalo_add_reaction",
        { threadId: "g1", msgId: "h1", reaction: "none", threadType: 1 },
    ],
    [
        "react unknown reaction",
        {},
        {},
        "zalo_add_reaction",
        { threadId: "g1", msgId: "b1", reaction: "zzz", threadType: 1 },
    ],
    [
        "react unknown message",
        {},
        {},
        "zalo_add_reaction",
        { threadId: "g1", msgId: "nn", reaction: "like", threadType: 1 },
    ],
    ["list threads all", {}, {}, "zalo_list_threads", { type: "all" }],
    ["list threads dm", {}, {}, "zalo_list_threads", { type: "dm" }],
    ["list threads group", {}, {}, "zalo_list_threads", { type: "group" }],
    ["search threads", {}, {}, "zalo_search_threads", { query: "nhom", type: "all", limit: 10 }],
    [
        "search threads cache not ready",
        { cacheReady: false },
        {},
        "zalo_search_threads",
        { query: "a", type: "dm", limit: 3 },
    ],
    ["mark read", {}, {}, "zalo_mark_read", { cursor: 5 }],
    ["history plain", {}, {}, "zalo_get_history", { threadId: "g1", threadType: 1, limit: 50 }],
    [
        "history filters",
        {},
        {},
        "zalo_get_history",
        {
            threadId: "g1",
            threadType: 0,
            senderId: "u1",
            since: "2026-01-02T00:00:00Z",
            until: "2026-01-05T10:00:00.000Z",
            limit: 2,
        },
    ],
    ["history paged", {}, {}, "zalo_get_history", { threadId: "g1", threadType: 1, limit: 2, lastMsgId: "h9" }],
    ["history hasMore no cursor", {}, {}, "zalo_get_history", { threadId: "g1", threadType: 1, limit: 1 }],
    ["history epoch since", {}, {}, "zalo_get_history", { threadId: "g1", threadType: 1, since: 0, limit: 50 }],
    ["history no store", { withStores: false }, {}, "zalo_get_history", { threadId: "g1", threadType: 1, limit: 50 }],
    ["search history no filter", {}, {}, "zalo_search_history", { limit: 50 }],
    ["search history empty strings", {}, {}, "zalo_search_history", { senderId: "", threadId: "", limit: 50 }],
    ["search history epoch 0", {}, {}, "zalo_search_history", { since: 0, limit: 50 }],
    [
        "search history full",
        {},
        {},
        "zalo_search_history",
        { senderId: "u1", threadId: "g1", since: 1000, until: "2026-03-01T00:00:00Z", limit: 10, before: "h5" },
    ],
    ["search history no store", { withStores: false }, {}, "zalo_search_history", { senderId: "u1", limit: 50 }],
    ["group joins", {}, {}, "zalo_get_group_joins", { limit: 50 }],
    [
        "group joins filtered",
        {},
        {},
        "zalo_get_group_joins",
        { threadId: "g1", userId: "u5", since: "2026-01-01T08:00:00Z", until: 5000, limit: 3 },
    ],
    ["group joins no log", { withStores: false }, {}, "zalo_get_group_joins", { limit: 50 }],
    ["join requests", {}, {}, "zalo_list_join_requests", { threadId: "g1" }],
    ["join requests unknown group", {}, {}, "zalo_list_join_requests", { threadId: "zz" }],
    ["join requests error", {}, {}, "zalo_list_join_requests", { threadId: "g1" }, { fail: "getPendingGroupMembers" }],
    [
        "review approve",
        {},
        {},
        "zalo_review_join_requests",
        { threadId: "g1", userIds: [" p1 ", "p2", "p1", "p3", "p4"], action: "approve" },
    ],
    ["review reject", {}, {}, "zalo_review_join_requests", { threadId: "g1", userIds: ["p2"], action: "reject" }],
    [
        "review blank ids",
        {},
        {},
        "zalo_review_join_requests",
        { threadId: "g1", userIds: ["  ", ""], action: "approve" },
    ],
    [
        "review error",
        {},
        {},
        "zalo_review_join_requests",
        { threadId: "g1", userIds: ["p1"], action: "reject" },
        { fail: "reviewPendingMemberRequest" },
    ],
    ["labels all", {}, {}, "zalo_get_labels", { refresh: false }],
    ["labels thread", {}, {}, "zalo_get_labels", { threadId: "d1", refresh: true }],
    ["labels thread none", {}, {}, "zalo_get_labels", { threadId: "x9", refresh: false }],
    ["labels error", {}, {}, "zalo_get_labels", { refresh: false }, { fail: "getLabels" }],
    ["view media local", {}, { media: { autoOpen: false } }, "zalo_view_media", { messageId: "b2", open: false }],
    ["view media in thread", {}, {}, "zalo_view_media", { messageId: "b2", threadId: "d1", open: false }],
    ["view media missing", {}, {}, "zalo_view_media", { messageId: "nope", open: false }],
    ["view media no attachment", {}, {}, "zalo_view_media", { messageId: "b1", open: false }],
];

async function runCase([label, worldOpts, config, tool, args, apiOpts = {}, loggedIn = false]) {
    const log = [];
    const w = world(log, worldOpts);
    const api = fakeApi(log, "api", apiOpts);
    if (loggedIn) __setSessionForTests(fakeApi(log, "liveApi", apiOpts), "own");
    const handlers = {};
    const server = { registerTool: (name, _spec, fn) => (handlers[name] = fn) };
    registerTools(server, api, w.buffer, {}, config, w.nameCache, w.historyStore, w.joinLog, w.syncLog);
    try {
        const res = await handlers[tool](structuredClone(args));
        const text = res.content[0].text;
        let body;
        try {
            body = JSON.parse(text);
        } catch {
            // The outbox path is this machine's home folder: keep the snapshot portable.
            body = text.split(OUTBOX_DIR).join("<OUTBOX>");
        }
        return { label, isError: res.isError === true, contentType: res.content[0].type, body, calls: log };
    } finally {
        clearSession();
    }
}

describe("mcp-tools contract", () => {
    let errSpy;
    before(() => {
        errSpy = console.error;
        console.error = () => {};
    });
    after(() => {
        console.error = errSpy;
    });

    it("registers exactly the 15 zalo_* tools", () => {
        const names = [];
        registerTools({ registerTool: (n) => names.push(n) }, {}, {}, {}, {}, null, null, null, null);
        assert.deepEqual(names.sort(), [
            "zalo_add_reaction",
            "zalo_get_group_joins",
            "zalo_get_history",
            "zalo_get_labels",
            "zalo_get_messages",
            "zalo_list_join_requests",
            "zalo_list_threads",
            "zalo_mark_read",
            "zalo_review_join_requests",
            "zalo_search_history",
            "zalo_search_threads",
            "zalo_send_file",
            "zalo_send_message",
            "zalo_send_typing",
            "zalo_view_media",
        ]);
    });

    it("the label list is read once and then served from the one-minute cache", async () => {
        const log = [];
        const handlers = {};
        const server = { registerTool: (name, _spec, fn) => (handlers[name] = fn) };
        registerTools(server, fakeApi(log), {}, {}, {}, null, null, null, null);
        const first = JSON.parse((await handlers.zalo_get_labels({ refresh: false })).content[0].text);
        const second = JSON.parse((await handlers.zalo_get_labels({ refresh: false })).content[0].text);
        const third = JSON.parse((await handlers.zalo_get_labels({ refresh: true })).content[0].text);
        assert.deepEqual([first.cached, second.cached, third.cached], [false, true, false]);
        assert.equal(log.length, 2);
    });

    it("every handler returns and calls exactly what it did before", async () => {
        const got = [];
        for (const c of CASES) got.push(plain(await runCase(c)));
        if (process.env.UPDATE_SNAPSHOT === "1") {
            writeFileSync(SNAPSHOT, JSON.stringify(got, null, 2) + "\n");
        }
        const want = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
        assert.equal(got.length, want.length);
        for (let i = 0; i < got.length; i++) assert.deepEqual(got[i], want[i], got[i].label);
    });
});
