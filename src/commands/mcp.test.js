/**
 * Behaviour lock for `mcp start`, the long-running process NAOTA keeps up for each Zalo account.
 * The action runs against a fake zca-js listener (an EventEmitter) and recording fakes for every stateful
 * collaborator (buffer, filter, stores, notifier, live push, transports). The pure helpers (normalising,
 * replay window, backoff, join parsing) stay real. Everything the process logs, calls and pushes is compared
 * with a golden record taken before the rewrite; NAOTA reads several of these stderr lines.
 * Needs `mock.module`: without --experimental-test-module-mocks the file re-runs itself with the flag.
 *
 * Refresh the golden file only on purpose: MCP_GOLDEN=write node --experimental-test-module-mocks <this file>
 */

import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";

const SELF = fileURLToPath(import.meta.url);
const GOLDEN = SELF.replace(/\.test\.js$/, ".test.golden.json");

if (typeof mock.module !== "function") {
    test("mcp start behaviour (child run with module mocks)", () => {
        const r = spawnSync(process.execPath, ["--experimental-test-module-mocks", SELF], {
            encoding: "utf8",
            env: { ...process.env, FORCE_COLOR: "0" },
        });
        assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    });
} else {
    process.env.FORCE_COLOR = "0";
    const sandbox = mkdtempSync(join(tmpdir(), "mcp-test-"));
    process.env.HOME = sandbox;
    process.env.USERPROFILE = sandbox;

    let trace = [];
    let frozen = false;
    const note = (...entry) => {
        if (!frozen) trace.push(entry);
    };
    const tagOf = (v) => {
        if (v && typeof v === "object" && v.__tag) return `<${v.__tag}>`;
        if (typeof v === "function") return `<fn ${v.name || "anonymous"}>`;
        return v;
    };

    /** Per-test knobs read by the fakes. */
    let env;
    const freshEnv = () => ({
        api: null,
        plan: [],
        config: { limits: {}, media: {} },
        ownIdThrows: false,
        serverThrows: false,
        httpThrows: false,
        pushOn: false,
        onPush: null,
        unwatched: new Set(),
        noise: new Set(),
        inBuffer: new Set(),
        unknownNames: new Set(),
        names: {},
        ingestThrows: false,
        gap: null,
        due: false,
        initThrows: false,
        nameGate: null,
        marked: [],
        stored: [],
    });

    const url = (p) => new URL(p, import.meta.url).href;
    const realConfig = await import("../mcp/mcp-config.js");
    const realJoins = await import("../mcp/group-joins.js");
    const realSync = await import("../mcp/sync-log.js");

    mock.module(url("../core/zalo-client.js"), {
        namedExports: {
            setSelfListen: (on) => note("setSelfListen", on),
            async autoLogin(jsonMode) {
                note("autoLogin", jsonMode);
                const step = env.plan.shift();
                if (step instanceof Error) throw step;
                if (step) env.api = step;
            },
            getApi() {
                if (!env.api) throw new Error("Not logged in. Run: naota-zalo login");
                return env.api;
            },
            getOwnId() {
                if (env.ownIdThrows) throw new Error("no own id");
                return "me";
            },
            clearSession() {
                note("clearSession");
                env.api = null;
            },
        },
    });

    mock.module(url("../mcp/mcp-config.js"), {
        namedExports: { ...realConfig, loadMCPConfig: () => env.config },
    });

    class FakeJoinLog {
        constructor(path, max) {
            this.__tag = "JoinLog";
            note("new JoinLog", path, max);
        }
        add(records) {
            note("joinLog.add", records);
        }
    }
    mock.module(url("../mcp/group-joins.js"), {
        namedExports: { ...realJoins, GroupJoinLog: FakeJoinLog },
    });

    class FakeBuffer {
        constructor(size, age) {
            this.__tag = "Buffer";
            note("new Buffer", size, age);
        }
        push(tid, msg) {
            note("buffer.push", tid, msg);
        }
        has(tid, id) {
            return env.inBuffer.has(id);
        }
        cursor() {
            return 7;
        }
        setOnPush(fn) {
            note("buffer.setOnPush");
            env.onPush = fn;
        }
    }
    mock.module(url("../mcp/message-buffer.js"), { namedExports: { MessageBuffer: FakeBuffer } });

    class FakeHistory {
        constructor(max, opts) {
            this.__tag = "History";
            note("new History", max, opts);
        }
        ingest(tid, msgs) {
            if (env.ingestThrows) throw new Error("disk full");
            note(
                "history.ingest",
                tid,
                msgs.map((m) => m.msgId),
            );
            return msgs.length;
        }
        threads() {
            return env.stored;
        }
        threadIds() {
            return ["t1", "t2", "t3"];
        }
    }
    mock.module(url("../mcp/history-store.js"), { namedExports: { HistoryStore: FakeHistory } });

    class FakeSync {
        constructor(path) {
            this.__tag = "Sync";
            note("new Sync", path);
        }
        onConnected() {
            note("sync.onConnected");
        }
        onDisconnected() {
            note("sync.onDisconnected");
        }
        currentGap() {
            return env.gap;
        }
        onBackfill({ dm, group }, replay) {
            env.marked.push({ ...replay, exhausted: [dm.exhausted, group.exhausted] });
            const brief = (r) => ({
                ingested: r.ingested,
                oldestTs: r.oldestTs,
                exhausted: r.exhausted,
                raws: r.raws.length,
            });
            note("sync.onBackfill", brief(dm), brief(group));
        }
        dueHeartbeat() {
            note("sync.dueHeartbeat");
            return env.due;
        }
        heartbeat() {
            note("sync.heartbeat");
        }
    }
    mock.module(url("../mcp/sync-log.js"), { namedExports: { ...realSync, SyncLog: FakeSync } });

    class FakeFilter {
        constructor(config) {
            this.__tag = "Filter";
            note("new Filter", config === env.config);
        }
        shouldWatch(id, _type) {
            return !env.unwatched.has(id);
        }
        shouldKeep(n) {
            return !env.noise.has(n.id);
        }
    }
    mock.module(url("../mcp/thread-filter.js"), { namedExports: { ThreadFilter: FakeFilter } });

    mock.module(url("../mcp/mcp-server.js"), {
        namedExports: {
            SERVER_VERSION: "9.9.9",
            async createMCPServer(...args) {
                note("createMCPServer", args.map(tagOf));
                if (env.serverThrows) throw new Error("stdio broke");
            },
        },
    });

    mock.module(url("../mcp/live-push.js"), {
        namedExports: {
            pushTargetFromEnv: () => (env.pushOn ? { url: "http://push.test" } : null),
            createLivePush({ target, version, state }) {
                note("createLivePush", target, version, state());
                return {
                    enabled: env.pushOn,
                    notify: (ev) => note("push", ev, state()),
                    stop: () => note("push.stop"),
                };
            },
        },
    });

    function registerTools() {}
    mock.module(url("../mcp/mcp-tools.js"), { namedExports: { registerTools } });

    mock.module(url("../mcp/mcp-http-transport.js"), {
        namedExports: {
            createHTTPServer(fn, deps, port, token, host) {
                const shown = {};
                for (const [k, v] of Object.entries(deps)) shown[k] = tagOf(v);
                note("createHTTPServer", tagOf(fn), shown, port, token, host);
                if (env.httpThrows) throw new Error("port busy");
                return { __tag: "Http", close: () => note("http.close") };
            },
        },
    });

    class FakeNotifier {
        constructor(api, config) {
            this.__tag = "Notifier";
            note("new Notifier", tagOf(api), config === env.config);
        }
        onMessage(n) {
            note("notifier.onMessage", n.id);
        }
        destroy() {
            note("notifier.destroy");
        }
    }
    mock.module(url("../mcp/notifier.js"), { namedExports: { ZaloNotifier: FakeNotifier } });

    class FakeNames {
        constructor() {
            this.__tag = "Names";
        }
        async init(api) {
            note("names.init", tagOf(api));
            if (env.initThrows) throw new Error("friends list down");
        }
        needsName(id) {
            return env.unknownNames.has(id);
        }
        async ensureGroupName(api, id) {
            note("names.ensureGroupName", tagOf(api), id);
            await (env.nameGate ?? new Promise((r) => setImmediate(r)));
            env.unknownNames.delete(id);
            env.names[id] = "Group " + id;
        }
        get(id) {
            return env.names[id] ? { name: env.names[id] } : undefined;
        }
        noteGroupName(id, name) {
            note("names.noteGroupName", id, name);
        }
    }
    mock.module(url("../mcp/thread-name-cache.js"), { namedExports: { ThreadNameCache: FakeNames } });

    mock.module(url("../mcp/media-downloader.js"), {
        namedExports: {
            isDownloadableMedia: (type) => type === "chat.photo",
            autoDownloadMedia: (n, opts) => note("autoDownloadMedia", n.id, opts),
        },
    });

    const { Command } = await import("commander");
    const { registerMCPCommands } = await import("./mcp.js");

    /** A fake zca-js API. `oldPages[type]` lists what each requestOldMessages call answers with (undefined = no answer). */
    function fakeApi(tag) {
        const listener = new EventEmitter();
        const api = {
            __tag: "Api " + tag,
            listener,
            oldPages: { 0: [], 1: [] },
            oldThrows: false,
            startThrows: false,
            pending: null,
        };
        listener.start = (o) => {
            note("listener.start", tag, o);
            if (api.startThrows) throw new Error("socket refused");
        };
        listener.stop = () => {
            note("listener.stop", tag);
            throw new Error("already stopped");
        };
        listener.requestOldMessages = (type, cursor) => {
            note("requestOldMessages", tag, type, cursor);
            if (api.oldThrows) throw new Error("socket gone");
            const page = api.oldPages[type].shift();
            if (page === undefined) return;
            setImmediate(() => {
                listener.emit("old_messages", [{ data: { msgId: "noise" } }], type === 0 ? 1 : 0);
                listener.emit("old_messages", page, type);
            });
        };
        api.getPendingGroupMembers = async (gid) => {
            note("getPendingGroupMembers", tag, gid);
            if (api.pending === "hang") return new Promise(() => {});
            if (api.pending instanceof Error) throw api.pending;
            return api.pending;
        };
        return api;
    }

    const saved = {};
    let sigint = null;

    beforeEach(() => {
        env = freshEnv();
        trace = [];
        frozen = false;
        sigint = null;
        mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_700_000_000_000 });
        saved.error = console.error;
        saved.log = console.log;
        saved.exit = process.exit;
        saved.once = process.once;
        console.error = (...a) => {
            const line = format(...a);
            if (!line.startsWith("(node:")) note("stderr", line);
        };
        console.log = (...a) => note("stdout", format(...a));
        process.exit = (code) => {
            note("exit", code);
            frozen = true;
        };
        process.once = function (ev, fn) {
            if (ev === "SIGINT") {
                sigint = fn;
                return process;
            }
            return saved.once.call(process, ev, fn);
        };
    });

    afterEach(() => {
        console.error = saved.error;
        console.log = saved.log;
        process.exit = saved.exit;
        process.once = saved.once;
        mock.timers.reset();
    });

    const settle = async () => {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    async function wait(ms) {
        mock.timers.tick(ms);
        await settle();
    }
    async function start(args = []) {
        const program = new Command();
        program.exitOverride();
        registerMCPCommands(program);
        program.parseAsync(["node", "cli", "mcp", "start", ...args]).catch((e) => note("reject", e.message));
        await settle();
    }

    const T0 = 1_700_000_000_000;
    const raw = (over = {}, data = {}) => ({
        type: 0,
        threadId: "u1",
        isSelf: false,
        ...over,
        data: {
            msgId: "m1",
            cliMsgId: "c1",
            uidFrom: "u1",
            dName: "An",
            ts: String(T0 - 1000),
            msgType: "webchat",
            content: "hi",
            ...data,
        },
    });

    function scrub(value) {
        const root = sandbox.replace(/\\/g, "/");
        return JSON.parse(JSON.stringify(value).replace(/\\\\/g, "/").split(root).join("<TMP>"));
    }
    const results = {};
    const record = (name, extra = {}) => {
        results[name] = scrub({ trace, ...extra });
    };

    test("stdio start with defaults, then Ctrl+C", async () => {
        env.api = fakeApi("a");
        await start();
        await wait(15_000);
        env.due = true;
        await wait(15_000);
        assert.equal(typeof sigint, "function");
        sigint();
        env.api.listener.emit("disconnected", 1000);
        env.api.listener.emit("closed", 1000);
        await settle();
        record("stdio");
    });

    test("tuned limits, an empty config and the no-self flag reach the constructors", async () => {
        env.api = fakeApi("a");
        env.config = {
            limits: {
                bufferMaxAge: "30m",
                bufferMaxSize: 50,
                historyMaxPerThread: 10,
                historyKeepDays: 3,
                historyBackfillPages: 1,
                historyBackfillPageTimeout: "2s",
                groupJoinsMax: 9,
            },
            media: { downloadDir: "/dl" },
        };
        await start(["--no-self", "--config", "x.json"]);
        const first = trace;
        trace = [];
        env = freshEnv();
        env.api = fakeApi("b");
        env.config = {};
        await start();
        record("limits", { first });
    });

    test("sign-in failure", async () => {
        env.plan = [new Error("cookie expired")];
        await start();
        record("loginFail");
    });

    test("HTTP transport options and bad ports", async () => {
        const runs = {};
        const cases = {
            full: ["--http", "8123", "--auth", "  tok  ", "--host", "0.0.0.0"],
            blankAuth: ["--http", "65535", "--auth", "   "],
            plain: ["--http", "1"],
            zero: ["--http", "0"],
            word: ["--http", "abc"],
            big: ["--http", "65536"],
            frac: ["--http", "80.5"],
        };
        for (const [name, args] of Object.entries(cases)) {
            env = freshEnv();
            env.api = fakeApi(name);
            trace = [];
            frozen = false;
            await start(args);
            runs[name] = trace;
        }
        env = freshEnv();
        env.api = fakeApi("busy");
        env.httpThrows = true;
        trace = [];
        frozen = false;
        await start(["--http", "9000"]);
        runs.busy = trace;
        env = freshEnv();
        env.api = fakeApi("h");
        trace = [];
        frozen = false;
        await start(["--http", "9001"]);
        sigint();
        runs.close = trace;
        trace = [];
        record("http", { runs });
    });

    test("non-fatal name cache failure, fatal server and listener failures", async () => {
        env.api = fakeApi("a");
        env.initThrows = true;
        env.serverThrows = true;
        await start();
        const first = trace;
        env = freshEnv();
        env.api = fakeApi("b");
        env.api.startThrows = true;
        trace = [];
        frozen = false;
        await start();
        record("failures", { first });
    });

    test("live messages: filters, self, media, unknown groups, broken input", async () => {
        const api = fakeApi("a");
        env.api = api;
        env.pushOn = true;
        env.config = { limits: {}, media: { downloadDir: "/media" } };
        await start();
        const L = api.listener;
        env.onPush();
        L.emit("message", raw());
        L.emit("message", raw({ isSelf: true }, { msgId: "self1" }));
        env.unwatched.add("u9");
        L.emit("message", raw({ threadId: "u9" }, { msgId: "unw" }));
        env.noise.add("noisy");
        L.emit("message", raw({}, { msgId: "noisy" }));
        env.names.u2 = "Binh";
        L.emit(
            "message",
            raw(
                { threadId: "u2" },
                { msgId: "pic", msgType: "chat.photo", content: { href: "https://img/1.jpg", title: "p" } },
            ),
        );
        L.emit(
            "message",
            raw({ isSelf: true }, { msgId: "mypic", msgType: "chat.photo", content: { href: "https://img/2.jpg" } }),
        );
        L.emit("message", raw({}, { msgId: "nourl", msgType: "chat.photo", content: { title: "x" } }));
        L.emit("message", raw({}, { msgId: "doc", msgType: "share.file", content: { href: "https://f" } }));
        env.unknownNames.add("g5");
        L.emit(
            "message",
            raw(
                { type: 1, threadId: "g5" },
                { msgId: "newgroup", msgType: "chat.photo", content: { href: "https://img/3.jpg" } },
            ),
        );
        await settle();
        L.emit("message", raw({ type: 1, threadId: "g5" }, { msgId: "known" }));
        env.unknownNames.add("u7");
        L.emit("message", raw({ threadId: "u7" }, { msgId: "dmUnknown" }));
        env.ingestThrows = true;
        L.emit("message", raw({}, { msgId: "noHistory" }));
        env.ingestThrows = false;
        L.emit("message", { type: 0, threadId: "u1", isSelf: false });
        L.emit("message", raw({ threadId: "" }, { msgId: "" }));
        await settle();
        record("messages");
    });

    test("live messages with --no-self", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start(["--no-self"]);
        api.listener.emit("message", raw({ isSelf: true }, { msgId: "mine" }));
        api.listener.emit("message", raw({}, { msgId: "theirs" }));
        api.listener.emit("reaction", {
            threadId: "u1",
            isSelf: true,
            isGroup: false,
            data: {
                msgId: "r0",
                uidFrom: "me",
                ts: T0,
                content: { rIcon: "/-heart", rMsg: [{ gMsgID: "m1", cMsgID: "c1" }] },
            },
        });
        await settle();
        record("noSelf");
    });

    test("reactions", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start();
        const L = api.listener;
        const react = (over = {}, data = {}) => ({
            threadId: "g1",
            isSelf: false,
            isGroup: true,
            ...over,
            data: {
                msgId: "r1",
                uidFrom: "u3",
                dName: "Chi",
                ts: T0 - 5,
                content: { rIcon: "/-heart", rMsg: [{ gMsgID: "m1", cMsgID: "c1" }] },
                ...data,
            },
        });
        L.emit("reaction", react());
        L.emit(
            "reaction",
            react(
                { isSelf: true, isGroup: false, threadId: "u1" },
                { msgId: undefined, content: { rIcon: "", rMsg: [{ gMsgID: 5 }] } },
            ),
        );
        L.emit("reaction", react({}, { content: { rIcon: "/-ok" } }));
        L.emit("reaction", react({ threadId: "" }));
        env.unwatched.add("g2");
        L.emit("reaction", react({ threadId: "g2" }));
        L.emit("reaction", {
            threadId: "g1",
            get data() {
                throw new Error("bad frame");
            },
        });
        L.emit("reaction", null);
        await settle();
        record("reactions");
    });

    test("recalls", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start();
        const L = api.listener;
        const undo = (over = {}, content = { globalMsgId: 1, cliMsgId: 2, deleteMsg: 1 }) => ({
            threadId: "g1",
            isSelf: false,
            isGroup: true,
            ...over,
            data: { msgId: "z1", uidFrom: "u3", dName: "Chi", ts: T0 - 5, content },
        });
        L.emit("undo", undo());
        L.emit("undo", undo({ isSelf: true, isGroup: false, threadId: "u1" }));
        L.emit("undo", undo({}, {}));
        env.unwatched.add("g2");
        L.emit("undo", undo({ threadId: "g2" }));
        L.emit("undo", null);
        await settle();
        record("recalls");
    });

    test("group events: names, joins, join requests", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start();
        const L = api.listener;
        L.emit("group_event", { type: "update", threadId: "g1", data: { groupName: "Shop" } });
        L.emit("group_event", { type: "update", threadId: "", data: { groupId: "g8", groupName: "Eight" } });
        L.emit("group_event", {
            type: "join",
            threadId: "g1",
            data: {
                groupName: "Shop",
                sourceId: "me",
                time: T0 - 9,
                updateMembers: [{ id: "n1", dName: "Nam" }, { id: "me" }, "n2"],
            },
        });
        env.unwatched.add("g2");
        L.emit("group_event", { type: "join", threadId: "g2", data: { updateMembers: [{ id: "n3" }] } });
        L.emit("group_event", { type: "join", threadId: "g1", data: { updateMembers: [] } });
        api.pending = { time: 1, users: [{ uid: "p1", dpn: "Phuong" }] };
        L.emit("group_event", {
            type: "join_request",
            threadId: "g1",
            data: { uids: ["p1", "p2", "p1"], totalPending: 2, time: T0 - 3 },
        });
        await settle();
        api.pending = new Error("not admin");
        L.emit("group_event", { type: "join_request", threadId: "g3", data: { uids: ["p3"] } });
        await settle();
        api.pending = "hang";
        L.emit("group_event", { type: "join_request", threadId: "g4", data: { uids: ["p4"] } });
        await settle();
        await wait(8_000);
        L.emit("group_event", { type: "join_request", threadId: "g2", data: { uids: ["p5"] } });
        env.ownIdThrows = true;
        L.emit("group_event", { type: "join", threadId: "g1", data: { updateMembers: [{ id: "n9" }] } });
        L.emit("group_event", null);
        await settle();
        record("groupEvents");
    });

    test("connect: history backfill, recovered messages, superseded runs", async () => {
        const api = fakeApi("a");
        env.api = api;
        env.config = { limits: { historyBackfillPages: 3 }, media: {} };
        await start();
        const L = api.listener;
        api.oldPages[0] = [
            [
                raw({}, { msgId: "d1", ts: String(T0 - 50_000) }),
                raw({ threadId: "u2" }, { msgId: "d2", ts: String(T0 - 60_000), actionId: "act2" }),
            ],
            [raw({}, { msgId: "d3", ts: "x" }), { threadId: "", data: { msgId: "skip" } }, raw({}, { msgId: "act2" })],
        ];
        api.oldPages[1] = [[raw({ type: 1, threadId: "g7" }, { msgId: "gm1", ts: String(T0 - 10) })], []];
        env.unknownNames.add("g7");
        L.emit("connected");
        await settle();
        await wait(1);
        // A drop and reconnect inside this process: the replay feeds the live buffer.
        L.emit("disconnected", 1006);
        await wait(10_000);
        api.oldPages[0] = [
            [
                raw({}, { msgId: "late", ts: String(T0 + 9_000) }),
                raw({ isSelf: true }, { msgId: "lateSelf", ts: String(T0 + 9_500) }),
                raw({}, { msgId: "early", ts: String(T0 - 400_000) }),
            ],
        ];
        api.oldPages[1] = [
            [
                raw({ type: 1, threadId: "g7" }, { msgId: "gm2", ts: String(T0 + 9_100) }),
                raw({ type: 1, threadId: "g7" }, { msgId: "gm1", ts: String(T0 + 9_050) }),
            ],
        ];
        env.inBuffer.add("gm1");
        L.emit("connected");
        await settle();
        await wait(8_000);
        await wait(8_000);
        // A recorded outage gap, a backfill that times out and one that throws.
        env.gap = { from: T0 + 20_000, to: T0 + 50_000, recovered: false };
        api.oldPages[0] = [undefined];
        api.oldPages[1] = [
            [raw({ type: 1, threadId: "g7" }, { msgId: "gm3", ts: String(T0 + 30_000) })],
            [raw({ type: 1, threadId: "g7" }, { msgId: "gm4", ts: String(T0 + 31_000) })],
        ];
        L.emit("connected");
        await settle();
        await wait(8_000);
        await wait(8_000);
        env.gap = { from: T0, to: T0 + 4_000, recovered: true };
        api.oldPages[0] = [[]];
        api.oldPages[1] = [[]];
        L.emit("connected");
        await settle();
        api.oldThrows = true;
        L.emit("connected");
        await settle();
        api.oldThrows = false;
        // Two connects back to back: the first run gives up.
        api.oldPages[0] = [[raw({}, { msgId: "s1" })], [raw({}, { msgId: "s2" })]];
        api.oldPages[1] = [[]];
        L.emit("connected");
        L.emit("connected");
        await settle();
        await wait(8_000);
        await wait(8_000);
        await wait(8_000);
        // A broken backfill: a raw that toHistoryMessage cannot read.
        env.gap = null;
        api.oldPages[0] = [[null]];
        L.emit("connected");
        await settle();
        await wait(8_000);
        record("backfill");
    });

    test("closes: duplicate session, backoff, thrash warning, re-login paths", async () => {
        const a = fakeApi("a");
        env.api = a;
        await start();
        a.listener.emit("connected");
        await settle();
        await wait(61_000);
        a.listener.emit("closed", 1000);
        await settle();
        const b = fakeApi("b");
        env.plan = [b];
        await wait(5_000);
        b.listener.emit("connected");
        await settle();
        b.listener.emit("closed", 1000);
        await settle();
        const c = fakeApi("c");
        env.plan = [new Error("first try"), c];
        await wait(5_000);
        await wait(30_000);
        c.listener.emit("closed", 1006);
        await settle();
        const d = fakeApi("d");
        env.plan = [d];
        await wait(10_000);
        d.listener.emit("connected");
        await settle();
        d.listener.emit("closed", 1000);
        await settle();
        const e = fakeApi("e");
        env.plan = [e];
        await wait(20_000);
        e.listener.emit("connected");
        await settle();
        await wait(60_000);
        e.listener.emit("closed", 1000);
        await settle();
        env.plan = [new Error("a"), new Error("b")];
        await wait(5_000);
        await wait(30_000);
        const first = trace;
        env = freshEnv();
        env.api = fakeApi("z");
        trace = [];
        frozen = false;
        await start();
        env.api.listener.emit("closed", 3000);
        await settle();
        record("closes", { first });
    });

    test("a drop while group names are looked up loses no message", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start();
        const [bus, asked] = [api.listener, T0 - 3_600_000];
        env.gap = { from: asked, to: T0, recovered: false };
        api.oldPages[0] = [[raw({}, { msgId: "dm-missed", ts: String(T0 - 1_800_000) })], []];
        api.oldPages[1] = [[raw({ type: 1, threadId: "g7" }, { msgId: "group-missed", ts: String(T0 - 900_000) })], []];
        env.unknownNames.add("g7");
        let openGate;
        env.nameGate = new Promise((r) => (openGate = r));
        bus.emit("connected");
        await settle();
        assert.equal(env.marked.length, 0, "the outage is covered only once its messages are in the buffer");

        // The socket flaps; the second connect is too soon after the first to be a gap of its own, and Zalo
        // replays nothing this time.
        bus.emit("disconnected", 1006);
        env.gap = null;
        api.oldPages[0] = [[]];
        api.oldPages[1] = [[]];
        bus.emit("connected");
        openGate();
        await settle();
        const fed = trace.filter((e) => e[0] === "buffer.push").map((e) => e[2].id);
        assert.deepEqual(fed.sort(), ["dm-missed", "group-missed"]);
        assert.ok(env.marked.some((m) => m.since === asked));
    });

    test("a replay cut short while paging is owed by the next one", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start();
        const asked = T0 - 3_600_000;
        env.gap = { from: asked, to: T0, recovered: false };
        api.oldPages[0] = [undefined]; // no answer yet when the socket drops
        api.listener.emit("connected");
        await settle();
        api.listener.emit("disconnected", 1006);
        env.gap = null;
        await wait(1_000);
        api.oldPages[0] = [[raw({}, { msgId: "old", ts: String(T0 - 1_800_000) })], []];
        api.oldPages[1] = [[]];
        api.listener.emit("connected");
        await settle();
        const fed = trace.filter((e) => e[0] === "buffer.push").map((e) => e[2].id);
        assert.deepEqual(fed, ["old"]);
        assert.equal(env.marked.at(-1).since, asked);
    });

    test("groups that Zalo did not replay are not reported as covered", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start();
        env.gap = { from: T0 - 60_000, to: T0, recovered: false };
        // Both kinds were busy an hour before the outage; only the direct chats come back.
        env.stored = [
            [{ threadType: "dm", timestamp: T0 - 3_600_000 }],
            [{ threadType: "group", timestamp: T0 - 3_600_000 }],
        ];
        api.oldPages[0] = [[raw({}, { msgId: "seen", ts: String(T0 - 3_600_000) })], []];
        api.oldPages[1] = [[]];
        api.listener.emit("connected");
        await settle();
        assert.deepEqual(env.marked.at(-1).exhausted, [true, false]);
    });

    test("listener errors are rate limited", async () => {
        const api = fakeApi("a");
        env.api = api;
        await start();
        api.listener.emit("error", new Error("decode failed"));
        api.listener.emit("error", "text error");
        api.listener.emit("error", { type: "typed" });
        await wait(60_000);
        api.listener.emit("error", {});
        await wait(1_000);
        api.listener.emit("error", null);
        await settle();
        record("errors");
    });

    test("matches the golden record", () => {
        if (process.env.MCP_GOLDEN === "write") {
            writeFileSync(GOLDEN, JSON.stringify(results, null, 2) + "\n");
        }
        assert.ok(existsSync(GOLDEN), "golden file missing");
        const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
        for (const name of Object.keys(golden)) {
            assert.deepEqual(results[name], golden[name], `scenario ${name}`);
        }
        assert.deepEqual(Object.keys(results).sort(), Object.keys(golden).sort());
        // The lines NAOTA parses out of this process's stderr.
        const lines = results.closes.first.filter((e) => e[0] === "stderr").map((e) => e[1]);
        assert.ok(lines.some((l) => /Re-login in \d+s\.\.\. \(reconnect #\d+, rapid #\d+\)$/.test(l)));
        assert.ok(results.stdio.trace.some((e) => e[1]?.startsWith?.("[mcp] Config loaded: {")));
        rmSync(sandbox, { recursive: true, force: true });
    });
}
