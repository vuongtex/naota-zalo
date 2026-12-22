/**
 * Behaviour lock for `listen`: drives the command action against a fake zca-js listener (an EventEmitter),
 * a fake session module and a stubbed fetch, then compares everything it printed, posted, saved and called
 * with a golden record taken before the rewrite. Needs `mock.module`, so without
 * --experimental-test-module-mocks the file re-runs itself in a child process that has the flag.
 *
 * Refresh the golden file only on purpose: LISTEN_GOLDEN=write node --experimental-test-module-mocks <this file>
 */

import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";

const SELF = fileURLToPath(import.meta.url);
const GOLDEN = SELF.replace(/\.test\.js$/, ".test.golden.json");

if (typeof mock.module !== "function") {
    test("listen behaviour (child run with module mocks)", () => {
        const r = spawnSync(process.execPath, ["--experimental-test-module-mocks", SELF], {
            encoding: "utf8",
            env: { ...process.env, FORCE_COLOR: "0" },
        });
        assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    });
} else {
    process.env.FORCE_COLOR = "0";
    const sandbox = mkdtempSync(join(tmpdir(), "listen-test-"));
    process.env.HOME = sandbox;
    process.env.USERPROFILE = sandbox;

    let trace = [];
    let frozen = false;
    const note = (...entry) => {
        if (!frozen) trace.push(entry);
    };

    // The session module: getApi / autoLogin / clearSession, steered by `session`.
    const session = { api: null, plan: [] };
    mock.module(new URL("../core/zalo-client.js", import.meta.url).href, {
        namedExports: {
            getApi() {
                if (!session.api) throw new Error("Not logged in. Run: naota-zalo login");
                return session.api;
            },
            async autoLogin(jsonMode) {
                note("autoLogin", jsonMode);
                const step = session.plan.shift();
                if (step instanceof Error) throw step;
                if (step) session.api = step;
            },
            clearSession() {
                note("clearSession");
                session.api = null;
            },
        },
    });

    const { Command } = await import("commander");
    const { registerListenCommand } = await import("./listen.js");

    function fakeApi(tag) {
        const listener = new EventEmitter();
        listener.start = (o) => note("start", tag, o);
        listener.stop = () => {
            note("stop", tag);
            if (api.stopThrows) throw new Error("stop boom");
        };
        const api = {
            tag,
            listener,
            acceptFails: false,
            stopThrows: false,
            async acceptFriendRequest(uid) {
                note("acceptFriendRequest", tag, uid);
                if (api.acceptFails) throw new Error("accept boom");
                return { ok: true };
            },
        };
        return api;
    }

    const saved = {};
    let sigint = null;
    let fetchFails = false;

    beforeEach(() => {
        trace = [];
        frozen = false;
        sigint = null;
        fetchFails = false;
        session.api = null;
        session.plan = [];
        mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
        saved.error = console.error;
        saved.log = console.log;
        saved.exit = process.exit;
        saved.once = process.once;
        saved.fetch = globalThis.fetch;
        console.error = (...a) => {
            const line = format(...a);
            // Node's own warnings about the experimental mocking are not output of the command.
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
        globalThis.fetch = async (url, init) => {
            note("fetch", url, init.method, init.headers, JSON.parse(init.body), !!init.signal);
            if (fetchFails) throw new Error("hook down");
            return { ok: true };
        };
    });

    afterEach(() => {
        console.error = saved.error;
        console.log = saved.log;
        process.exit = saved.exit;
        process.once = saved.once;
        globalThis.fetch = saved.fetch;
        mock.timers.reset();
    });

    const settle = async () => {
        for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
    };

    async function start(args, json = false) {
        const program = new Command();
        program.option("--json");
        program.exitOverride();
        registerListenCommand(program);
        program.parseAsync(["node", "cli", ...(json ? ["--json"] : []), "listen", ...args]).catch((e) => {
            note("reject", e.message);
        });
        await settle();
    }

    async function wait(ms) {
        mock.timers.tick(ms);
        await settle();
    }

    const dm = (over = {}) => ({
        type: 0,
        threadId: "u1",
        isSelf: false,
        data: { msgId: "m1", cliMsgId: "c1", uidFrom: "u1", dName: "An", msgType: "webchat", content: "hello" },
        ...over,
    });

    function scrub(value) {
        const root = sandbox.replace(/\\/g, "/");
        return JSON.parse(JSON.stringify(value).replace(/\\\\/g, "/").split(root).join("<TMP>"));
    }

    const results = {};
    function record(name, extra = {}) {
        results[name] = scrub({ trace, ...extra });
    }

    test("plain start, every message shape, friend events and the default event set", async () => {
        const api = fakeApi("a");
        session.api = api;
        await start([]);
        const L = api.listener;
        L.emit("message", dm());
        L.emit("message", dm({ isSelf: true, data: { ...dm().data, msgId: "m2" } }));
        L.emit(
            "message",
            dm({
                type: 1,
                threadId: "g1",
                data: {
                    ...dm().data,
                    msgId: "m3",
                    content: { title: "Doc", href: "https://x/y" },
                    msgType: "share.file",
                },
            }),
        );
        L.emit("message", dm({ data: { msgId: "m4", content: { foo: 1 } } }));
        L.emit("message", dm({ data: { msgId: "m5", content: null, msgType: "chat.sticker" } }));
        L.emit("message", dm({ data: { msgId: "m6" } }));
        for (const t of [0, 1, 2, 3, 4, 5, 6, 7, 9]) {
            L.emit("friend_event", {
                type: t,
                threadId: "f" + t,
                isSelf: false,
                data: { fromUid: "f" + t, message: t === 2 ? "hi" : undefined },
            });
        }
        L.emit("group_event", { type: "join", threadId: "g1", isSelf: false, data: {} });
        L.emit("reaction", { threadId: "g1", isSelf: false, isGroup: true, data: {} });
        L.emit("error", new Error("ws"));
        await settle();
        record("plain");
        assert.ok(trace.some((e) => e[1] === "  ● Listening for Zalo events... Press Ctrl+C to stop."));
    });

    test("json mode, all events, user filter, no-self, webhook and save", async () => {
        const api = fakeApi("a");
        session.api = api;
        const dir = join(sandbox, "logs", "deep");
        await start(
            [
                "-e",
                "message, friend,group,reaction",
                "-f",
                "user",
                "-w",
                "http://hook.test/x",
                "--no-self",
                "--auto-accept",
                "--save",
                dir,
            ],
            true,
        );
        const L = api.listener;
        L.emit("message", dm());
        L.emit("message", dm({ isSelf: true }));
        L.emit("message", dm({ type: 1, threadId: "g1" }));
        L.emit("friend_event", { type: 2, threadId: "f2", isSelf: false, data: { fromUid: "f2", message: "add me" } });
        L.emit("friend_event", { type: 2, threadId: "f3", isSelf: true, data: { fromUid: "f3" } });
        L.emit("group_event", { type: "leave", threadId: "g1", isSelf: true, data: { x: 1 } });
        L.emit("reaction", { threadId: "u1", isSelf: true, isGroup: false, data: {} });
        L.emit("reaction", { threadId: "u1", isSelf: false, isGroup: false, data: { r: 1 } });
        fetchFails = true;
        L.emit("message", dm({ data: { ...dm().data, msgId: "m9" } }));
        await settle();
        const files = {};
        for (const f of readdirSync(dir).sort()) files[f] = readFileSync(join(dir, f), "utf8");
        record("json", { files });
    });

    test("group filter, auto-accept failure and an existing save dir", async () => {
        const api = fakeApi("a");
        api.acceptFails = true;
        session.api = api;
        const dir = join(sandbox, "exists");
        await start(["-f", "group", "--auto-accept", "--save", dir]);
        await start(["-f", "group", "--auto-accept", "--save", dir]);
        api.listener.emit("message", dm());
        api.listener.emit("message", dm({ type: 1, threadId: "g9", isSelf: true }));
        api.listener.emit("message", { type: 1, isSelf: false, data: { msgId: "nt", content: "no thread" } });
        api.listener.emit("friend_event", { type: 2, threadId: "f2", isSelf: false, data: { fromUid: "f2" } });
        await settle();
        record("groupFilter", { files: readdirSync(dir).sort() });
    });

    test("no session at start", async () => {
        await start(["--webhook", "http://hook.test/x"]);
        record("noSession");
    });

    test("lifecycle: drops, duplicate session, re-login paths and Ctrl+C", async () => {
        const a = fakeApi("a");
        const b = fakeApi("b");
        const c = fakeApi("c");
        session.api = a;
        await start(["-e", "message"]);
        a.listener.emit("connected");
        a.listener.emit("message", dm());
        await wait(65_000);
        a.listener.emit("disconnected", 1006, "x");
        a.listener.emit("closed", 1000, "x");
        await settle();
        session.plan = [b];
        await wait(4_999);
        await wait(1);
        b.listener.emit("connected");
        b.listener.emit("message", dm());
        await wait(3_700_000);
        b.listener.emit("closed", 1006);
        await settle();
        session.plan = [new Error("expired"), c];
        await wait(5_000);
        await wait(30_000);
        c.listener.emit("connected");
        a.listener.emit("message", dm({ data: { ...dm().data, msgId: "old" } }));
        session.api = c;
        assert.equal(typeof sigint, "function");
        c.stopThrows = true;
        sigint();
        c.listener.emit("disconnected", 1000);
        c.listener.emit("closed", 1000);
        await settle();
        record("lifecycle");
    });

    test("lifecycle: both re-logins fail, and duplicate session", async () => {
        const a = fakeApi("a");
        session.api = a;
        await start(["--save", join(sandbox, "s2")]);
        a.listener.emit("closed", 4000);
        await settle();
        session.plan = [new Error("one"), new Error("two")];
        await wait(5_000);
        await wait(30_000);
        const first = trace;
        trace = [];
        frozen = false;
        const d = fakeApi("d");
        session.api = d;
        await start([]);
        d.listener.emit("closed", 3000);
        await settle();
        record("relogFail", { first });
    });

    test("Ctrl+C with a save dir", async () => {
        const a = fakeApi("a");
        session.api = a;
        await start(["--save", join(sandbox, "s3")]);
        a.listener.emit("message", dm());
        await wait(7_000);
        sigint();
        await settle();
        record("sigint");
    });

    test("matches the golden record", () => {
        if (process.env.LISTEN_GOLDEN === "write") {
            writeFileSync(GOLDEN, JSON.stringify(results, null, 2) + "\n");
        }
        assert.ok(existsSync(GOLDEN), "golden file missing");
        const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
        for (const name of Object.keys(golden)) {
            assert.deepEqual(results[name], golden[name], `scenario ${name}`);
        }
        assert.deepEqual(Object.keys(results).sort(), Object.keys(golden).sort());
        rmSync(sandbox, { recursive: true, force: true });
    });
}
