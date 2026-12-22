/**
 * Characterization tests for `oa listen`.
 *
 * No socket is ever opened: node:http's createServer is swapped for a fake (and
 * the ESM named export re-synced) so the request handler can be driven with fake
 * request/response objects. The clock is frozen so timestamps are stable.
 * Each scenario records everything observable (stdout, stderr, responses) and is
 * pinned by a SHA-256 of that transcript plus a few readable assertions.
 */

import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { EventEmitter } from "node:events";
import { createHash, createHmac } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";

const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const realCreateServer = http.createServer;
const realLog = console.log;
const realErr = console.error;

let sandbox;
let Command;
let registerOAListenCommand;

/** Everything a scenario produced, in order. */
let trace;
/** Handlers given to the fake createServer. */
let handlers;

function fakeCreateServer(handler) {
    handlers.push(handler);
    return {
        listen(port, cb) {
            trace.push(["listen", port]);
            if (typeof cb === "function") cb();
            return this;
        },
        close() {
            trace.push(["close"]);
        },
    };
}

/** Send one fake request through the captured handler and return what it answered. */
function send(handler, { method = "GET", url = "/", headers = {}, body } = {}) {
    const req = new EventEmitter();
    Object.assign(req, { method, url, headers, destroy: () => trace.push(["destroy"]) });
    const res = {
        status: null,
        headers: null,
        body: null,
        writeHead(status, h) {
            this.status = status;
            this.headers = h ?? null;
        },
        end(b) {
            this.body = b ?? null;
            trace.push(["res", this.status, this.headers, this.body]);
        },
    };
    handler(req, res);
    if (body !== undefined) {
        for (const chunk of Array.isArray(body) ? body : [body]) req.emit("data", chunk);
        req.emit("end");
    }
    return res;
}

/** Start `oa listen` with the given flags; resolves once its server handler exists. */
async function startListener(args) {
    const program = new Command();
    program.exitOverride();
    program.option("--json");
    const oa = program.command("oa");
    registerOAListenCommand(oa, program);
    program.parseAsync(["node", "naota-zalo", ...args]);
    for (let i = 0; i < 50 && handlers.length === 0; i++) await new Promise((r) => setImmediate(r));
    assert.equal(handlers.length, 1, "listener should create exactly one server");
    return handlers[0];
}

function digest() {
    const text = JSON.stringify(trace, null, 1);
    const hash = createHash("sha256").update(JSON.stringify(trace)).digest("hex");
    // Set OA_TRACE_DIR to keep each transcript on disk (named by its hash) when a pin needs debugging.
    if (process.env.OA_TRACE_DIR) fs.writeFileSync(join(process.env.OA_TRACE_DIR, `${hash}.json`), text);
    return hash;
}

function sign(body, secret) {
    return createHmac("sha256", secret).update(body).digest("hex");
}

let signalSnapshot;

before(async () => {
    sandbox = fs.mkdtempSync(join(tmpdir(), "oa-listen-home-"));
    process.env.HOME = sandbox;
    process.env.USERPROFILE = sandbox;
    http.createServer = (...a) => fakeCreateServer(a.find((x) => typeof x === "function"));
    syncBuiltinESMExports();
    ({ Command } = await import("commander"));
    ({ registerOAListenCommand } = await import("./oa-listen.js"));
});

after(() => {
    http.createServer = realCreateServer;
    syncBuiltinESMExports();
    process.env.HOME = savedEnv.HOME;
    process.env.USERPROFILE = savedEnv.USERPROFILE;
    fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
    trace = [];
    handlers = [];
    signalSnapshot = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
    mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 2, 3, 4, 5) });
    console.log = (...a) => trace.push(["out", a.join(" ")]);
    // Node 20/22 print a one-time "ExperimentalWarning" for mock timers through console.error: not the command's output.
    console.error = (...a) => {
        const line = a.join(" ");
        if (!/ExperimentalWarning/.test(line)) trace.push(["err", line]);
    };
});

afterEach(() => {
    console.log = realLog;
    console.error = realErr;
    mock.timers.reset();
    for (const sig of ["SIGINT", "SIGTERM"]) {
        for (const fn of process.listeners(sig)) {
            if (!signalSnapshot[sig].includes(fn)) process.removeListener(sig, fn);
        }
    }
});

/** Every event the listener knows, in the order its --events help lists them. */
const ALL = ["follow", "unfollow"].concat(
    ["text", "image", "file", "location", "sticker", "gif"].map((k) => `user_send_${k}`),
    ["button", "link"].map((k) => `user_click_${k}`),
);

describe("oa listen command tree", () => {
    it("registers the listen subcommand with its flags and defaults", () => {
        const program = new Command();
        const oa = program.command("oa");
        registerOAListenCommand(oa, program);
        const cmd = oa.commands.find((c) => c.name() === "listen");
        assert.ok(cmd);
        const flags = Object.fromEntries(cmd.options.map((o) => [o.flags, o.defaultValue]));
        assert.deepEqual(flags, {
            "-p, --port <port>": "3000",
            "-s, --secret <key>": undefined,
            "--no-verify": undefined,
            "-e, --events <list>": "all",
            "--path <path>": "/webhook",
            "--verify-domain <code>": undefined,
        });
        const ev = cmd.options.find((o) => o.long === "--events");
        assert.ok(ev.description.includes(ALL.join(",")));
    });
});

describe("oa listen startup", () => {
    it("warns without a secret and prints the banner", async () => {
        await startListener(["oa", "listen", "-p", "4100", "-e", "follow, user_send_text"]);
        const text = trace.map((t) => t[1]).join("\n");
        assert.match(text, /No --secret provided\. MAC verification disabled\. Use --secret for security\./);
        assert.match(text, /OA webhook listener started on port 4100/);
        assert.match(text, /Webhook URL: http:\/\/localhost:4100\/webhook/);
        assert.match(text, /Events: follow, user_send_text/);
        assert.match(text, /MAC verify: disabled/);
        assert.equal(digest(), "c36fb21a260e993f736caae15e320b8d0f238a6e93620e1c3a50fce427b9c1e3");
    });

    it("is quiet in --json mode and reports MAC enabled when a secret is given", async () => {
        await startListener(["--json", "oa", "listen", "-s", "k"]);
        assert.deepEqual(trace, [["listen", 3000]]);
        trace = [];
        handlers = [];
        await startListener(["oa", "listen", "-s", "k", "--path", "/hook"]);
        const text = trace.map((t) => t[1]).join("\n");
        assert.match(text, /MAC verify: enabled/);
        assert.match(text, /Webhook URL: http:\/\/localhost:3000\/hook/);
        assert.doesNotMatch(text, /No --secret/);
        assert.equal(digest(), "e877e7f0cfb425c56ac9174a851782073d374f757851d6b1ae9089d7d683fe4c");
    });

    it("does not warn when --no-verify is given without a secret", async () => {
        await startListener(["oa", "listen", "--no-verify"]);
        assert.doesNotMatch(trace.map((t) => t[1]).join("\n"), /No --secret/);
    });
});

describe("oa listen request handling", () => {
    it("answers the hub.challenge GET and falls back to health JSON", async () => {
        const h = await startListener(["oa", "listen", "--no-verify"]);
        trace = [];
        const r = send(h, { url: "/webhook?hub.challenge=abc123" });
        assert.equal(r.status, 200);
        assert.equal(r.body, "abc123");
        const r2 = send(h, { url: "/webhook" });
        assert.equal(r2.body, JSON.stringify({ status: "ok", webhook: "/webhook" }));
        send(h, { url: "/elsewhere" });
        send(h, { url: "/zalo_verifierXYZ.html" });
        send(h, { url: "/" });
        assert.equal(digest(), "f51e6265afd627a90941f8d0528c5f389d7346cedde0babaa91d63cc71cac124");
    });

    it("serves domain verification when --verify-domain is set", async () => {
        const h = await startListener(["oa", "listen", "--no-verify", "--verify-domain", "CODE9"]);
        trace = [];
        const r = send(h, { url: "/zalo_verifierCODE9.html" });
        assert.equal(r.headers["Content-Type"], "text/html");
        assert.match(r.body, /content="CODE9"/);
        assert.match(r.body, /zalo verification/);
        const root = send(h, { url: "/" });
        assert.match(root.body, /Zalo OA Webhook/);
        assert.equal(digest(), "3535cd1b6b8c53f77ac2a1b59ea350060b91261aee3bf15b46ac9b1fc66addad");
    });

    it("prints a human line for every known event and a preview for unknown ones", async () => {
        const h = await startListener(["oa", "listen", "--no-verify"]);
        trace = [];
        for (const name of ALL) {
            const ev = { event_name: name, sender: { id: "u1" }, message: { text: "hi" } };
            const r = send(h, { method: "POST", url: "/webhook", body: JSON.stringify(ev) });
            assert.equal(r.body, '{"status":"ok"}');
        }
        send(h, { method: "POST", url: "/webhook", body: JSON.stringify({ event_type: "oa_send_text", user_id: 7 }) });
        send(h, { method: "POST", url: "/webhook", body: JSON.stringify({ foo: "x".repeat(300) }) });
        send(h, { method: "POST", url: "/webhook", body: JSON.stringify({ event_name: "follow" }) });
        assert.equal(digest(), "7ec16b296b25d8a34cc26e3a4d8f46eeb14156d0c32d5bea57ad6eb28e8431bc");
    });

    it("treats an event named like an object member as any unknown event", async () => {
        const h = await startListener(["oa", "listen", "--no-verify"]);
        for (const name of ["toString", "constructor", "__proto__"]) {
            trace = [];
            const r = send(h, { method: "POST", url: "/webhook", body: `{"event_name":"${name}"}` });
            assert.equal(r.status, 200);
            assert.ok(trace.some((t) => t[0] === "err" && t[1].includes(`[${name}]`)));
        }
    });

    it("prints events as JSON with _received_at in --json mode", async () => {
        const h = await startListener(["--json", "oa", "listen", "--no-verify"]);
        trace = [];
        send(h, { method: "POST", url: "/webhook", body: ['{"event_name":', '"follow","sender":{"id":"9"}}'] });
        const printed = JSON.parse(trace.find((t) => t[0] === "out")[1]);
        assert.equal(printed._received_at, "2026-01-02T03:04:05.000Z");
        assert.equal(digest(), "204a8f05fb806bd27b68170b093aceae462f80755f034290847ceebd18aa3dfc");
    });

    it("filters events not in --events", async () => {
        const h = await startListener(["oa", "listen", "--no-verify", "-e", "follow"]);
        trace = [];
        const r = send(h, { method: "POST", url: "/webhook", body: '{"event_name":"user_send_text"}' });
        assert.equal(r.status, 200);
        assert.equal(r.body, '{"status":"filtered"}');
        send(h, { method: "POST", url: "/webhook", body: '{"event_name":"follow"}' });
        assert.equal(digest(), "34630cd40cdcaa8f600fb83398398333364d8d4d9bb6883e4206c89423c79a19");
    });

    it("rejects bad JSON with 400", async () => {
        const h = await startListener(["oa", "listen", "--no-verify"]);
        trace = [];
        const r = send(h, { method: "POST", url: "/webhook", body: "{nope" });
        assert.equal(r.status, 400);
        assert.equal(r.body, '{"error":"Invalid JSON"}');
        assert.ok(trace.some((t) => t[0] === "err" && t[1].includes("Parse error: ")));
    });

    it("rejects bodies over 1 MB with 413", async () => {
        const h = await startListener(["oa", "listen", "--no-verify"]);
        trace = [];
        const req = new EventEmitter();
        Object.assign(req, { method: "POST", url: "/webhook", headers: {}, destroy: () => trace.push(["destroy"]) });
        const res = {
            writeHead(s) {
                this.status = s;
            },
            end(b) {
                trace.push(["res", this.status, b]);
            },
        };
        h(req, res);
        req.emit("data", Buffer.alloc(1024 * 1024 + 1, 97));
        assert.deepEqual(trace, [["destroy"], ["res", 413, '{"error":"Payload too large"}']]);
    });

    it("checks the MAC from either header, with or without the mac= prefix", async () => {
        const h = await startListener(["oa", "listen", "-s", "sek"]);
        trace = [];
        const body = '{"event_name":"user_send_text","sender":{"id":"a"},"message":{"text":"yo"}}';
        const good = sign(body, "sek");
        assert.equal(
            send(h, { method: "POST", url: "/webhook", headers: { "x-zevent-signature": `mac=${good}` }, body }).status,
            200,
        );
        assert.equal(send(h, { method: "POST", url: "/webhook", headers: { mac: good }, body }).status, 200);
        const bad = send(h, { method: "POST", url: "/webhook", headers: { mac: "00" }, body });
        assert.equal(bad.status, 401);
        assert.equal(bad.body, '{"error":"Invalid MAC"}');
        const wrongSameLen = send(h, { method: "POST", url: "/webhook", headers: { mac: "0".repeat(64) }, body });
        assert.equal(wrongSameLen.status, 401);
        assert.equal(send(h, { method: "POST", url: "/webhook", body }).status, 401);
        assert.equal(digest(), "9240ae4366d4969c89c227c238334b97d8dffd61de3ea1e5adbb0d0fd90ccf35");
    });

    it("prints the MAC rejection as JSON in --json mode", async () => {
        const h = await startListener(["--json", "oa", "listen", "-s", "sek"]);
        trace = [];
        send(h, { method: "POST", url: "/webhook", body: "{}" });
        const printed = JSON.parse(trace.find((t) => t[0] === "out")[1]);
        assert.deepEqual(printed, {
            event_type: "error",
            error: "Invalid or missing MAC",
            timestamp: "2026-01-02T03:04:05.000Z",
        });
    });

    it("skips MAC checks with --no-verify even when a secret is given", async () => {
        const h = await startListener(["oa", "listen", "-s", "sek", "--no-verify"]);
        trace = [];
        assert.equal(send(h, { method: "POST", url: "/webhook", body: '{"event_name":"follow"}' }).status, 200);
    });
});
