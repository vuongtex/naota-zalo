/**
 * Characterization tests for the `oa init` setup wizard.
 *
 * Nothing real happens here: HOME points at a temp folder, the OA REST client
 * gets a stub through setHttpClient, and node:http createServer,
 * node:child_process spawn and node:readline createInterface are replaced by
 * fakes (with the ESM named exports re-synced) so no port, browser, tunnel or
 * terminal prompt is touched. setTimeout and Date are mocked, so the wizard's
 * long timeouts never fire on their own and timestamps are stable.
 *
 * Each scenario records what the wizard did (console lines, prompts, spawned
 * processes, HTTP calls, callback responses, saved credentials) and pins that
 * transcript by SHA-256, next to a few readable assertions.
 */

import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import childProcess from "node:child_process";
import readline from "node:readline";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";

const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const real = {
    createServer: http.createServer,
    spawn: childProcess.spawn,
    createInterface: readline.createInterface,
    log: console.log,
    err: console.error,
};

let sandbox;
let credsFile;
let Command;
let registerOAInitCommand;
let oaClient;

let trace;
let handlers;
/** Per-scenario knobs for the fakes. */
let cfg;

function fakeServer(handler) {
    handlers.push(handler);
    const idx = handlers.length - 1;
    return {
        listen(port) {
            trace.push(["listen", idx, port]);
            const script = cfg.onListen.shift();
            if (script) setImmediate(() => script(handler));
            return this;
        },
        close() {
            trace.push(["close", idx]);
        },
    };
}

/** Opener and PATH-lookup programs differ per OS; record them by role so pins hold everywhere. */
const ROLE = {
    "explorer.exe": "<opener>",
    open: "<opener>",
    "xdg-open": "<opener>",
    where: "<which>",
    which: "<which>",
};

function fakeSpawn(cmd, args, opts) {
    trace.push(["spawn", ROLE[cmd] ?? cmd, args, opts]);
    const proc = new EventEmitter();
    proc.unref = () => {};
    proc.stdout = new EventEmitter();
    proc.stdout.setEncoding = () => {};
    proc.stderr = new EventEmitter();
    if (cmd === "where" || cmd === "which") {
        const code = cfg.missing.includes(args[0]) ? 1 : 0;
        process.nextTick(() => proc.emit("exit", code));
    } else if (cmd === "ngrok" || cmd === "cloudflared") {
        const plan = cfg.tunnel;
        setImmediate(() => {
            if (plan === "timeout") mock.timers.tick(15000);
            else if (plan === "crash") proc.emit("error", new Error("ENOENT"));
            else if (plan) for (const [stream, data] of plan) proc[stream].emit("data", data);
        });
    }
    return proc;
}

function fakeInterface() {
    return {
        question(q, cb) {
            const a = cfg.answers.length ? cfg.answers.shift() : "";
            trace.push(["ask", q, a]);
            cb(a);
        },
        close() {},
    };
}

function stubHttp(url, opts) {
    trace.push(["http", url, opts.method || "GET", String(opts.body ?? "")]);
    const reply = cfg.http.shift() ?? { error: 0, data: { name: "Shop", oa_id: "oa1", num_follower: 3 } };
    const body = JSON.stringify(reply);
    return Promise.resolve({ status: 200, text: () => Promise.resolve(body), json: () => Promise.resolve(reply) });
}

/** Build a fake request/response pair, run the handler, resolve with the response. */
function hit(handler, { method = "GET", url = "/", body } = {}) {
    return new Promise((resolve) => {
        const req = new EventEmitter();
        Object.assign(req, { method, url, headers: {} });
        const res = {
            writeHead(status, headers) {
                this.status = status;
                this.headers = headers ?? null;
            },
            end(b) {
                this.body = b ?? null;
                trace.push(["res", url, this.status, this.headers, this.body]);
                resolve(this);
            },
        };
        handler(req, res);
        if (body !== undefined) {
            req.emit("data", body);
            req.emit("end");
        }
    });
}

function readCreds() {
    return fs.existsSync(credsFile) ? JSON.parse(fs.readFileSync(credsFile, "utf8")) : null;
}

function seedCreds(obj) {
    fs.mkdirSync(join(sandbox, ".zalo-agent"), { recursive: true });
    fs.writeFileSync(credsFile, JSON.stringify(obj));
}

function makeProgram() {
    const program = new Command();
    program.exitOverride();
    program.option("--json");
    registerOAInitCommand(program.command("oa"), program);
    return program;
}

/** Run the wizard to completion. */
async function run(args) {
    await makeProgram().parseAsync(["node", "naota-zalo", ...args]);
    trace.push(["creds", readCreds()]);
}

/** Run a wizard that ends by waiting forever; return once `marker` was printed. */
async function runUntil(args, marker) {
    makeProgram().parseAsync(["node", "naota-zalo", ...args]);
    for (let i = 0; i < 200; i++) {
        if (trace.some((t) => typeof t[1] === "string" && t[1].includes(marker))) break;
        await new Promise((r) => setImmediate(r));
    }
    assert.ok(
        trace.some((t) => typeof t[1] === "string" && t[1].includes(marker)),
        `expected output containing ${marker}`,
    );
    trace.push(["creds", readCreds()]);
}

function digest() {
    const hash = createHash("sha256").update(JSON.stringify(trace)).digest("hex");
    // Set OA_TRACE_DIR to keep each transcript on disk (named by its hash) when a pin needs debugging.
    if (process.env.OA_TRACE_DIR) {
        fs.writeFileSync(join(process.env.OA_TRACE_DIR, `${hash}.json`), JSON.stringify(trace, null, 1));
    }
    return hash;
}

const text = () =>
    trace
        .filter((t) => t[0] === "out" || t[0] === "err")
        .map((t) => t[1])
        .join("\n");

const jsonResult = () => JSON.parse(trace.filter((t) => t[0] === "out").at(-1)[1]);

before(async () => {
    sandbox = fs.mkdtempSync(join(tmpdir(), "oa-init-home-"));
    process.env.HOME = sandbox;
    process.env.USERPROFILE = sandbox;
    credsFile = join(sandbox, ".zalo-agent", "oa-credentials.json");
    http.createServer = (...a) => fakeServer(a.find((x) => typeof x === "function"));
    childProcess.spawn = fakeSpawn;
    readline.createInterface = fakeInterface;
    syncBuiltinESMExports();
    ({ Command } = await import("commander"));
    oaClient = await import("../core/oa-client.js");
    ({ registerOAInitCommand } = await import("./oa-init.js"));
});

after(() => {
    http.createServer = real.createServer;
    childProcess.spawn = real.spawn;
    readline.createInterface = real.createInterface;
    syncBuiltinESMExports();
    oaClient.setHttpClient(null);
    process.env.HOME = savedEnv.HOME;
    process.env.USERPROFILE = savedEnv.USERPROFILE;
    fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
    trace = [];
    handlers = [];
    cfg = { answers: [], http: [], onListen: [], missing: [], tunnel: null };
    fs.rmSync(join(sandbox, ".zalo-agent"), { recursive: true, force: true });
    oaClient.setHttpClient(stubHttp);
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 4, 6, 7, 8, 9) });
    console.log = (...a) => trace.push(["out", a.join(" ")]);
    // Node 20/22 print a one-time "ExperimentalWarning" for mock timers through console.error: not the command's output.
    console.error = (...a) => {
        const line = a.join(" ");
        if (!/ExperimentalWarning/.test(line)) trace.push(["err", line]);
    };
});

afterEach(() => {
    console.log = real.log;
    console.error = real.err;
    mock.timers.reset();
});

/** A callback-server script: send the given OAuth redirect to the handler. */
const redirect = (url) => (handler) => hit(handler, { url });

describe("oa init command tree", () => {
    it("registers init with its flags and defaults", () => {
        const program = new Command();
        const oa = program.command("oa");
        registerOAInitCommand(oa, program);
        const cmd = oa.commands.find((c) => c.name() === "init");
        const flags = Object.fromEntries(cmd.options.map((o) => [o.flags, o.defaultValue]));
        assert.deepEqual(flags, {
            "--oa-id <id>": "default",
            "--app-id <id>": undefined,
            "--secret <key>": undefined,
            "--tunnel <type>": undefined,
            "--webhook-url <url>": undefined,
            "--verify-code <code>": undefined,
            "-p, --port <port>": "3000",
            "--skip-webhook": undefined,
            "--skip-login": undefined,
        });
    });
});

describe("oa init in agent mode (--app-id given)", () => {
    it("requires --secret", async () => {
        await run(["oa", "init", "--app-id", "A1"]);
        assert.match(text(), /--secret is required in non-interactive mode/);
        assert.equal(readCreds(), null);
        assert.equal(digest(), "5961ab1365c6997e033b66acf49c31fccf146e2904ede2f8ce794817336ca909");
    });

    it("saves credentials, skips login and webhook, verifies the profile", async () => {
        seedCreds({ default: { accessToken: "tok" } });
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login", "--skip-webhook"]);
        assert.deepEqual(jsonResult(), {
            steps: ["credentials_saved", "login_skipped", "profile_verified", "webhook_skipped", "complete"],
            ok: true,
            oa: { name: "Shop", id: "oa1", followers: 3 },
        });
        assert.equal(digest(), "b6d8c3c3911715a0fd3987320567adbde4739b1d5ea2789c9dd752addd336d90");
    });

    it("records a failed profile check and keeps going", async () => {
        seedCreds({ default: { accessToken: "tok" } });
        cfg.http.push({ error: -216, message: "Access token invalid" });
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login", "--skip-webhook"]);
        assert.ok(jsonResult().steps.includes("profile_verify_failed"));
        trace = [];
        fs.rmSync(credsFile);
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login", "--skip-webhook"]);
        assert.deepEqual(jsonResult().steps, [
            "credentials_saved",
            "login_skipped",
            "profile_verify_failed",
            "webhook_skipped",
            "complete",
        ]);
        assert.equal(digest(), "1804427e50551aa72ed22e2db7755a2763cf22da10e91edd45bd9d440eb915f7");
    });

    it("stores a given webhook URL and verify code", async () => {
        await run([
            "--json",
            "oa",
            "init",
            "--oa-id",
            "shop2",
            "--app-id",
            "A1",
            "--secret",
            "S1",
            "--skip-login",
            "--webhook-url",
            "https://x.example/webhook",
            "--verify-code",
            "VC",
        ]);
        const c = readCreds().shop2;
        assert.equal(c.webhookUrl, "https://x.example/webhook");
        assert.equal(c.verifyCode, "VC");
        assert.equal(jsonResult().webhookUrl, "https://x.example/webhook");
        assert.equal(digest(), "9b14541bec1895f0a5253977a7c711b254cdb6b525269db4a6b84408b7874d1f");
    });

    it("skips login by itself when a token already exists", async () => {
        seedCreds({ default: { appId: "OLD", secretKey: "OS", accessToken: "tok" } });
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--tunnel", "none"]);
        assert.deepEqual(jsonResult().steps, [
            "credentials_saved",
            "login_skipped",
            "profile_verified",
            "webhook_skipped",
            "complete",
        ]);
        assert.equal(digest(), "5c9a569c9b933c2cff44663c7eded453a9fd4b5332a4ef790316dd6fc1da8abb");
    });

    it("runs the OAuth callback flow and saves the tokens", async () => {
        cfg.http.push({ access_token: "AT", refresh_token: "RT", expires_in: 3600 });
        const done = run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-webhook"]);
        // Wait for the callback server, then drive both requests from here so their order is fixed:
        // a stray request (404) first, then the real redirect.
        for (let i = 0; i < 1000 && handlers.length === 0; i++) await new Promise((r) => setImmediate(r));
        assert.equal(handlers.length, 1, "callback server should be created");
        await hit(handlers[0], { url: "/favicon.ico" });
        await hit(handlers[0], { url: "/callback?code=C0DE&oa_id=OA77" });
        await done;
        const redirectUri = "http%3A%2F%2Flocalhost%3A3456%2Fcallback";
        // Spelled out instead of hashed so a mismatch on another platform shows a readable diff.
        assert.deepEqual(trace, [
            [
                "spawn",
                "<opener>",
                [`https://oauth.zaloapp.com/v4/oa/permission?app_id=A1&redirect_uri=${redirectUri}`],
                { detached: true, stdio: "ignore", shell: false, windowsHide: true },
            ],
            ["listen", 0, 3456],
            ["res", "/favicon.ico", 404, null, null],
            [
                "http",
                "https://oauth.zaloapp.com/v4/oa/access_token",
                "POST",
                `code=C0DE&app_id=A1&grant_type=authorization_code&redirect_uri=${redirectUri}`,
            ],
            [
                "res",
                "/callback?code=C0DE&oa_id=OA77",
                200,
                { "Content-Type": "text/html; charset=utf-8" },
                "<h2>Login successful!</h2><p>Return to terminal.</p>",
            ],
            ["close", 0],
            ["http", "https://openapi.zalo.me/v2.0/oa/getoa", "GET", ""],
            [
                "out",
                JSON.stringify(
                    {
                        steps: [
                            "credentials_saved",
                            "oauth_login_ok",
                            "profile_verified",
                            "webhook_skipped",
                            "complete",
                        ],
                        ok: true,
                        expiresIn: 3600,
                        oa: { name: "Shop", id: "oa1", followers: 3 },
                    },
                    null,
                    2,
                ),
            ],
            [
                "creds",
                {
                    default: {
                        appId: "A1",
                        secretKey: "S1",
                        updatedAt: "2026-05-06T07:08:09.000Z",
                        accessToken: "AT",
                        refreshToken: "RT",
                        expiresIn: 3600,
                        oaId: "OA77",
                    },
                },
            ],
        ]);
        assert.deepEqual(Object.keys(readCreds().default), [
            "appId",
            "secretKey",
            "updatedAt",
            "accessToken",
            "refreshToken",
            "expiresIn",
            "oaId",
        ]);
    });

    it("reports an OAuth redirect without a code", async () => {
        cfg.onListen.push(redirect("/callback?error_description=User%20denied"));
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-webhook"]);
        assert.deepEqual(jsonResult(), {
            steps: ["credentials_saved"],
            ok: false,
            error: "User denied",
        });
        assert.match(text(), /Login failed: User denied/);
        assert.equal(digest(), "3287d284e57a6249a59bc1641368957d445a9c1b59fce9667f0f5b4960caf622");
    });

    it("reports a token exchange error", async () => {
        cfg.onListen.push(redirect("/callback?code=X"));
        cfg.http.push({ error: -14002, error_name: "invalid_code" });
        await run(["oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-webhook"]);
        assert.match(text(), /Login failed: Token error -14002: invalid_code/);
        assert.equal(digest(), "5eb44e5341204b4c39573298d645b1727cf8fce90cc586e6810ed45badcfb172");
    });

    it("reports a missing tunnel binary", async () => {
        cfg.missing.push("ngrok");
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login"]);
        assert.equal(jsonResult().error, "ngrok not found. Install: brew install ngrok");
        assert.equal(digest(), "8dd32e224322cfb18902030f0c4832a84fbf134fd9c1a5177de429fade595c8a");
    });

    it("starts ngrok, saves the webhook URL and serves the webhook", async () => {
        cfg.tunnel = [["stdout", '{"lvl":"info","url":"https://ab12.ngrok.app"}']];
        await run([
            "--json",
            "oa",
            "init",
            "--app-id",
            "A1",
            "--secret",
            "S1",
            "--skip-login",
            "-p",
            "4555",
            "--verify-code",
            "VV",
        ]);
        const r = jsonResult();
        assert.equal(r.tunnelUrl, "https://ab12.ngrok.app");
        assert.equal(r.webhookUrl, "https://ab12.ngrok.app/webhook");
        assert.equal(readCreds().default.verifyCode, "VV");
        const wh = handlers[0];
        await hit(wh, { url: "/zalo_verifierVV.html" });
        await hit(wh, { url: "/" });
        await hit(wh, {
            method: "POST",
            url: "/webhook",
            body: '{"event_name":"user_send_text","sender":{"id":"u"},"message":{"text":"hey"}}',
        });
        await hit(wh, { method: "POST", url: "/webhook", body: '{"event_name":"follow"}' });
        await hit(wh, { method: "POST", url: "/webhook", body: "ping" });
        await hit(wh, { url: "/other" });
        assert.equal(digest(), "b6a0c3f0d1e1750472fe1a878727a66e50859a96efb217cb35a364297af27b3f");
    });

    it("serves placeholder verification when no code is stored", async () => {
        cfg.tunnel = [["stderr", "INF | https://foo-bar.trycloudflare.com |"]];
        await run([
            "--json",
            "oa",
            "init",
            "--app-id",
            "A1",
            "--secret",
            "S1",
            "--skip-login",
            "--tunnel",
            "cloudflared",
        ]);
        assert.equal(jsonResult().tunnelUrl, "https://foo-bar.trycloudflare.com");
        await hit(handlers[0], { url: "/zalo_verifier.html" });
        await hit(handlers[0], { url: "/" });
        assert.equal(digest(), "b947955d606491c565d67d8df9142f553c18af063512f34d556928a0ad927403");
    });

    it("reports a tunnel timeout and a tunnel that cannot start", async () => {
        cfg.tunnel = "timeout";
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login"]);
        assert.equal(jsonResult().error, "ngrok timeout");
        cfg.tunnel = "timeout";
        await run([
            "--json",
            "oa",
            "init",
            "--app-id",
            "A1",
            "--secret",
            "S1",
            "--skip-login",
            "--tunnel",
            "cloudflared",
        ]);
        assert.equal(jsonResult().error, "cloudflared timeout");
        cfg.tunnel = "crash";
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login"]);
        assert.equal(jsonResult().error, "ngrok failed to start: ENOENT");
        cfg.tunnel = "crash";
        await run([
            "--json",
            "oa",
            "init",
            "--app-id",
            "A1",
            "--secret",
            "S1",
            "--skip-login",
            "--tunnel",
            "cloudflared",
        ]);
        assert.equal(jsonResult().error, "cloudflared failed to start: ENOENT");
        assert.equal(digest(), "c39b3eab14c01e91d70f814d247ad3c2f69349b177a3771764f4d722d1c7aa64");
    });

    it("agent mode with n8n or server tunnel types only records the step", async () => {
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login", "--tunnel", "n8n"]);
        await run(["--json", "oa", "init", "--app-id", "A1", "--secret", "S1", "--skip-login", "--tunnel", "server"]);
        assert.equal(digest(), "54f9782c8ebbe934731aed69f227911e189e29a0d2173a762e4473474bde9f45");
    });
});

describe("oa init interactive wizard", () => {
    it("needs an App ID", async () => {
        cfg.answers.push("");
        await run(["oa", "init"]);
        assert.match(text(), /App ID is required\./);
        assert.equal(digest(), "d193734b779c58562d4487d7bc19e703868023b28446b904c8311ac129ea2215");
    });

    it("needs a Secret Key", async () => {
        cfg.answers.push("  A9  ", "");
        await run(["oa", "init"]);
        assert.match(text(), /Secret Key is required\./);
        assert.equal(digest(), "da85b5939a658c91ffe035250c63473b39aef8bfbb36b2f7e2423c2268501cb3");
    });

    it("reuses stored credentials, keeps the token, skips the webhook and prints the summary", async () => {
        seedCreds({ default: { appId: "OLD", secretKey: "OS", accessToken: "tok" } });
        cfg.answers.push("", "", "", "5");
        await run(["oa", "init"]);
        assert.match(text(), /Setup complete!/);
        assert.match(text(), /Quick Reference:/);
        assert.equal(digest(), "5469211855ac0817b9e16392cdbebffd4b01b096339e657251bed934b5d29f2f");
    });

    it("declines reuse, re-logs in through OAuth and chooses n8n", async () => {
        seedCreds({ default: { appId: "OLD", secretKey: "OS", accessToken: "tok" } });
        cfg.answers.push("n", "NEWAPP", "NEWSEC", "y", "", "4", "https://n8n.example/hook");
        cfg.onListen.push(redirect("/callback?code=K"));
        cfg.http.push({ access_token: "AT2", refresh_token: "RT2" });
        await run(["oa", "init"]);
        assert.equal(readCreds().default.webhookUrl, "https://n8n.example/hook");
        assert.equal(digest(), "25a475fa09b2c6b0e2bb353374528bbefac867da0cbc068f3d20c4fe891cd24d");
    });

    it("own server with domain verification help", async () => {
        cfg.answers.push("APP", "SEC", "", "3", "https://vps.example/webhook", "y", "CODE1");
        cfg.onListen.push(redirect("/callback?code=K"));
        cfg.http.push({ access_token: "AT", expires_in: 7200 });
        await runUntil(["oa", "init"], "Webhook listener running");
        assert.match(text(), /zalo_verifierCODE1\.html/);
        assert.equal(digest(), "6cf110e476a069f8aff35f01f2a11c93fe9eff5e20b0de49f12ca89d139ffa38");
    });

    it("own server without a URL, and n8n without a URL", async () => {
        cfg.answers.push("APP", "SEC", "", "3", "");
        cfg.onListen.push(redirect("/callback?code=K"));
        cfg.http.push({ access_token: "AT" });
        await run(["oa", "init"]);
        cfg.answers.push("", "", "4", "");
        await run(["oa", "init", "--skip-login"]);
        assert.equal(digest(), "7651af2fbaab63e3a8eb64e017c10e1aa7103d8ed0c05164d495c03b0abb6ee6");
    });

    it("default choice starts ngrok and saves the verification code", async () => {
        seedCreds({ default: { appId: "OLD", secretKey: "OS", accessToken: "tok" } });
        cfg.tunnel = [["stdout", '{"url":"https://zz.ngrok.app"}']];
        cfg.answers.push("y", "n", "", "", "VCODE", "");
        await runUntil(["oa", "init"], "Webhook listener running");
        assert.equal(readCreds().default.verifyCode, "VCODE");
        assert.equal(digest(), "ba6aed9cb2f20e78d875271af523553ef2aaa9f796c8563042e53c01ef6a9a2d");
    });

    it("cloudflared choice without a verification code", async () => {
        seedCreds({ default: { appId: "OLD", secretKey: "OS" } });
        cfg.tunnel = [["stdout", Buffer.from("https://q-w.trycloudflare.com")]];
        cfg.answers.push("", "", "2", "", "");
        await runUntil(["oa", "init", "--skip-login", "-p", "abc"], "Webhook listener running");
        assert.ok(trace.some((t) => t[0] === "listen" && t[2] === 3000));
        assert.equal(digest(), "937e64e43c10eb8e8f1b41a31159a382ff6e6a213d5fcd0830fd99cb2458ee0b");
    });

    it("given --webhook-url in interactive mode", async () => {
        seedCreds({ default: { appId: "OLD", secretKey: "OS" } });
        cfg.answers.push("Y", "");
        await runUntil(
            ["oa", "init", "--skip-login", "--webhook-url", "https://h.example/w"],
            "Webhook listener running",
        );
        assert.equal(digest(), "269528a2ee9b1686b1201cd0765bc86d70c7e4124e9dac9957603e7c715f1277");
    });

    it("interactive --skip-webhook and a failed profile warning", async () => {
        seedCreds({ default: { appId: "OLD", secretKey: "OS", accessToken: "tok" } });
        cfg.http.push({ error: 1, message: "bad" });
        cfg.answers.push("", "");
        await run(["oa", "init", "--skip-login", "--skip-webhook"]);
        assert.match(text(), /Could not verify OA profile: OA API error 1: bad/);
        assert.equal(digest(), "3189d10b22f35cf1817ca3d4cffdac809affc60baec5438d7803395b83f09582");
    });

    it("interactive tunnel failure and a missing cloudflared", async () => {
        cfg.tunnel = "timeout";
        cfg.answers.push("APP", "SEC", "", "1");
        await run(["oa", "init", "--skip-login"]);
        cfg.missing.push("cloudflared");
        cfg.answers.push("", "", "2");
        await run(["oa", "init", "--skip-login"]);
        assert.match(text(), /Tunnel failed: ngrok timeout/);
        assert.match(text(), /cloudflared not found\. Install: brew install cloudflared/);
        assert.equal(digest(), "dd1d4f23bae80756f6942d282785161a6aaae307e65f137e092140ffb2bfc6fe");
    });
});
