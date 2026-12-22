/**
 * Characterization of `login`, `logout`, `status`, `whoami` and `account ...` without any network.
 * NAOTA's QR sign-in (server/zalo_login.py) reads the `login --json` stdout lines, so those events and
 * every printed text are pinned here.
 *
 * - HOME points at a throwaway temp folder BEFORE any src module loads (the real ~/.zalo-agent-cli is
 *   never touched).
 * - "zca-js" is replaced by an in-memory stand-in and the QR web server by a recorder, through a
 *   module resolve hook, so nothing connects to Zalo or opens a port.
 */
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } = fs;
const HOME = mkdtempSync(join(tmpdir(), "nz-login-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.FORCE_COLOR = "0";
delete process.env.ZALO_JSON_MODE;

const FAKE_ZCA = `
export const LoginQRCallbackEventType = { QRCodeGenerated: 0, QRCodeExpired: 1, QRCodeScanned: 2, QRCodeDeclined: 3 };
export class Zalo {
    constructor(opts) { this.opts = opts; globalThis.__zcaStub.made.push(this); }
    async login(c) { this.loginArg = c; return globalThis.__zcaStub.onLogin(c); }
    async loginQR(o, cb) { this.qrArg = o; return globalThis.__zcaStub.onQR(cb); }
}`;
const FAKE_QR_SERVER = `
export function startQrServer(path, port) {
    const rec = { path, port, argc: arguments.length, closed: 0 };
    globalThis.__zcaStub.servers.push(rec);
    return { url: "http://fake", close() { rec.closed++; } };
}`;
const asData = (code) => "data:text/javascript," + encodeURIComponent(code);
const HOOKS = `
export async function resolve(spec, ctx, next) {
    if (spec === "zca-js") return { url: ${JSON.stringify(asData(FAKE_ZCA))}, shortCircuit: true };
    if (spec.endsWith("/utils/qr-http-server.js") && String(ctx.parentURL || "").includes("/commands/"))
        return { url: ${JSON.stringify(asData(FAKE_QR_SERVER))}, shortCircuit: true };
    return next(spec, ctx);
}`;
register(asData(HOOKS));

const stub = { made: [], servers: [], onLogin: null, onQR: null };
globalThis.__zcaStub = stub;

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
const CTX = { imei: "IMEI", cookie: [{ key: "zpw" }], userAgent: "UA", language: "vi", secretKey: "hidden" };

let Command;
let zc;
let accounts;
let credentials;
let qrPath;
let out;
let err;
const realLog = console.log;
const realErr = console.error;
const realWrite = process.stdout.write;
const realExit = process.exit;

class Exit extends Error {
    constructor(code) {
        super(`exit ${code}`);
        this.code = code;
    }
}

function api(ownId, { name = "Zalo Name", info, fail } = {}) {
    return {
        getOwnId: () => ownId,
        getContext: () => CTX,
        fetchAccountInfo: async () => {
            if (fail) throw new Error(fail);
            return info ?? { profile: { displayName: name, userId: ownId, phoneNumber: "0900" } };
        },
    };
}

async function run(...args) {
    const { registerLoginCommands } = await import("./login.js");
    const { registerAccountCommands } = await import("./account.js");
    const program = new Command();
    program.name("naota-zalo").option("--json").exitOverride();
    registerLoginCommands(program);
    registerAccountCommands(program);
    if (args.includes("--json")) process.env.ZALO_JSON_MODE = "1";
    let exitCode = null;
    // Capture raw stdout writes (displayQR's inline image) only while the command runs, and only text.
    // The test runner's child process reports to its parent through this same stdout with binary
    // (Buffer) chunks; those must pass through untouched or the report breaks and leaks into `out`.
    process.stdout.write = function (chunk, ...rest) {
        if (typeof chunk !== "string") return realWrite.call(this, chunk, ...rest);
        out.push(chunk);
        return true;
    };
    try {
        await program.parseAsync(["node", "naota-zalo", ...args]);
    } catch (e) {
        if (!(e instanceof Exit)) throw e;
        exitCode = e.code;
    } finally {
        process.stdout.write = realWrite;
    }
    return { out: out.join("\n"), err: [...err], exitCode };
}

before(async () => {
    ({ Command } = await import("commander"));
    credentials = await import("../core/credentials.js");
    assert.ok(resolve(credentials.CONFIG_DIR).startsWith(resolve(HOME)));
    accounts = await import("../core/accounts.js");
    zc = await import("../core/zalo-client.js");
    qrPath = (await import("../utils/qr-display.js")).getQRPath();
});

beforeEach(() => {
    rmSync(join(HOME, ".zalo-agent-cli"), { recursive: true, force: true });
    stub.made.length = 0;
    stub.servers.length = 0;
    stub.onLogin = async () => api("111");
    stub.onQR = async () => api("222");
    zc.clearSession();
    delete process.env.ZALO_JSON_MODE;
    out = [];
    err = [];
    console.log = (...a) => out.push(a.join(" "));
    console.error = (...a) => err.push(a.join(" "));
    process.exit = (code) => {
        throw new Exit(code);
    };
});

afterEach(() => {
    console.log = realLog;
    console.error = realErr;
    process.exit = realExit;
});

const savedCreds = (id) => JSON.parse(readFileSync(join(HOME, ".zalo-agent-cli", "credentials", `cred_${id}.json`)));

// ---------- login --credentials ----------

test("login --credentials: logs in, saves context credentials and the account", async () => {
    const file = join(HOME, "in.json");
    writeFileSync(file, JSON.stringify({ imei: "I0", cookie: "C0", userAgent: "U0", proxy: "http://a:b@h:1" }));
    const r = await run("login", "--credentials", file);
    assert.deepEqual(stub.made[0].loginArg, { imei: "I0", cookie: "C0", userAgent: "U0", proxy: "http://a:b@h:1" });
    assert.ok(stub.made[0].opts.agent);
    assert.deepEqual(r.err, ["  ● Using proxy: http://a:***@h:1", "  ✓ Logged in as Zalo Name (111)"]);
    assert.deepEqual(savedCreds("111"), { imei: "IMEI", cookie: [{ key: "zpw" }], userAgent: "UA", language: "vi" });
    assert.deepEqual(accounts.listAccounts(), [
        { ownId: "111", name: "Zalo Name", proxy: "http://a:b@h:1", active: true },
    ]);
    assert.equal(r.exitCode, null);
});

test("login --credentials: --proxy wins, name falls back to --name, file name, then ownId", async () => {
    const file = join(HOME, "in.json");
    writeFileSync(file, JSON.stringify({ imei: "I0", proxy: "http://file:1", name: "FromFile" }));
    stub.onLogin = async () => api("111", { fail: "offline" });
    let r = await run("login", "--credentials", file, "-p", "http://opt:2", "-n", "Opt");
    assert.deepEqual(r.err, ["  ● Using proxy: http://opt:2", "  ✓ Logged in as Opt (111)"]);
    assert.equal(accounts.getAccount("111").proxy, "http://opt:2");

    err.length = 0;
    zc.clearSession();
    r = await run("login", "--credentials", file);
    assert.deepEqual(r.err.at(-1), "  ✓ Logged in as FromFile (111)");

    err.length = 0;
    zc.clearSession();
    writeFileSync(file, JSON.stringify({ imei: "I0" }));
    stub.onLogin = async () => api("111", { info: { profile: {} } });
    r = await run("login", "--credentials", file);
    assert.deepEqual(r.err, ["  ✓ Logged in as 111 (111)"]);
    assert.equal(accounts.getAccount("111").proxy, null);
});

test("login --credentials: failures print one line and exit 1", async () => {
    const r = await run("login", "--credentials", join(HOME, "missing.json"));
    assert.equal(r.exitCode, 1);
    assert.equal(r.err.length, 1);
    assert.match(r.err[0], /^ {2}✗ Login from credentials failed: ENOENT/);

    err.length = 0;
    const file = join(HOME, "in.json");
    writeFileSync(file, "{}");
    stub.onLogin = async () => {
        throw new Error("cookie expired");
    };
    const r2 = await run("--json", "login", "--credentials", file);
    assert.deepEqual(r2.err, ["  ✗ Login from credentials failed: cookie expired"]);
    assert.equal(r2.exitCode, 1);
    assert.equal(r2.out, "");
});

// ---------- login (QR) ----------

test("login --json: QR event line, one QR server on the default port, login_success line", async () => {
    stub.onQR = async (cb) => {
        cb({ type: 0, data: { image: PNG_B64 } });
        cb({ type: 0, data: { image: PNG_B64 } });
        return api("222");
    };
    const r = await run("--json", "login");
    const lines = r.out.split("\n");
    assert.deepEqual(JSON.parse(lines[0]), {
        event: "qr",
        image: PNG_B64,
        file: qrPath,
        dataUrl: `data:image/png;base64,${PNG_B64}`,
    });
    assert.deepEqual(JSON.parse(lines.at(-1)), { event: "login_success", ownId: "222", name: "Zalo Name" });
    assert.equal(lines.at(-1), '{"event":"login_success","ownId":"222","name":"Zalo Name"}');
    assert.deepEqual(stub.servers, [{ path: qrPath, port: 18927, argc: 2, closed: 1 }]);
    assert.equal(stub.made[0].qrArg, null);
    assert.equal(stub.made[0].opts.logging, false);
    assert.deepEqual(r.err, []);
    assert.deepEqual(savedCreds("222"), { imei: "IMEI", cookie: [{ key: "zpw" }], userAgent: "UA", language: "vi" });
    assert.deepEqual(accounts.getActive(), { ownId: "222", name: "Zalo Name", proxy: null, active: true });
    assert.equal(r.exitCode, null);
});

test("login (human): info lines, custom QR port, proxy and name fallback", async () => {
    stub.onQR = async (cb) => {
        cb({ type: 0, data: { image: PNG_B64 } });
        return api("222", { fail: "x" });
    };
    const r = await run("login", "-p", "http://u:pw@h:3", "-n", "Shop", "-q", "5555");
    assert.equal(r.err[0], "  ● Using proxy: http://u:***@h:3");
    assert.equal(r.err[1], "  ● Generating QR code... Scan with Zalo mobile app.");
    assert.equal(r.err.at(-1), "  ✓ Logged in as Shop (222)");
    assert.deepEqual(stub.servers, [{ path: qrPath, port: 5555, argc: 2, closed: 1 }]);
    assert.deepEqual(accounts.getAccount("222"), {
        ownId: "222",
        name: "Shop",
        proxy: "http://u:pw@h:3",
        active: true,
    });
});

test("login without a QR event starts no server; --proxy is not shown in JSON-mode silence", async () => {
    const r = await run("--json", "login", "-p", "http://h:4");
    assert.deepEqual(stub.servers, []);
    assert.deepEqual(r.err, ["  ● Using proxy: http://h:4"]);
    assert.equal(r.out, '{"event":"login_success","ownId":"222","name":"Zalo Name"}');
});

test("login QR failure: login_error line in JSON mode, red line otherwise, exit 1, server closed", async () => {
    stub.onQR = async (cb) => {
        cb({ type: 0, data: { image: PNG_B64 } });
        throw new Error("QR expired");
    };
    let r = await run("--json", "login");
    assert.equal(r.out.split("\n").at(-1), '{"event":"login_error","message":"QR expired"}');
    assert.equal(r.exitCode, 1);
    assert.equal(stub.servers[0].closed, 1);

    out.length = 0;
    delete process.env.ZALO_JSON_MODE;
    stub.onQR = async () => {
        throw new Error("declined");
    };
    r = await run("login");
    assert.deepEqual(r.err, ["  ● Generating QR code... Scan with Zalo mobile app.", "  ✗ Login failed: declined"]);
    assert.equal(r.exitCode, 1);
});

test("login --json: a decline on the phone prints one login_error line and exits 1", async () => {
    stub.onQR = (cb) => {
        cb({ type: 0, data: { image: PNG_B64 } });
        cb({ type: 3, actions: {} });
        return new Promise(() => {});
    };
    const r = await Promise.race([run("--json", "login"), new Promise((done) => setTimeout(done, 500, null))]);
    assert.ok(r, "login still waiting after a decline");
    const last = JSON.parse(r.out.split("\n").at(-1));
    assert.equal(last.event, "login_error");
    assert.match(last.message, /Từ chối/);
    assert.equal(r.exitCode, 1);
    assert.equal(stub.servers[0].closed, 1);
});

test("account switch: a registry that cannot be written is a failed switch, not a crash", async () => {
    accounts.addAccount("a1", "Alice");
    credentials.saveCredentials("a1", { imei: "x" });
    const { renameSync, writeFileSync: write } = fs;
    const full = () => {
        throw new Error("disk full");
    };
    // Signing in works; saving the choice afterwards does not.
    stub.onLogin = async () => {
        fs.renameSync = full;
        fs.writeFileSync = full;
        return api("a1");
    };
    let r;
    try {
        r = await run("account", "switch", "a1");
    } finally {
        fs.renameSync = renameSync;
        fs.writeFileSync = write;
    }
    assert.equal(r.err.at(-1), "  ✗ Switch failed: disk full");
});

// ---------- logout / status / whoami ----------

test("logout keeps credentials and hints the remove command", async () => {
    accounts.addAccount("a1", "Alice");
    credentials.saveCredentials("a1", { imei: "x" });
    zc.__setSessionForTests(api("a1"), "a1");
    const r = await run("logout");
    assert.equal(zc.isLoggedIn(), false);
    assert.deepEqual(r.err, [
        "  ✓ Logged out (credentials kept — will auto-login on next command)",
        "  ● To fully remove: naota-zalo account remove a1",
    ]);
    assert.ok(credentials.loadCredentials("a1"));
    err.length = 0;
    rmSync(join(HOME, ".zalo-agent-cli"), { recursive: true, force: true });
    const r2 = await run("logout", "--purge");
    assert.deepEqual(r2.err, ["  ✓ Logged out (credentials kept — will auto-login on next command)"]);
});

test("logout --purge deletes credentials, the account and the QR image", async () => {
    accounts.addAccount("a1", "");
    accounts.addAccount("b2", "Bob");
    credentials.saveCredentials("b2", { imei: "x" });
    writeFileSync(qrPath, "png");
    const r = await run("logout", "--purge");
    assert.deepEqual(r.err, ["  ✓ Logged out and purged credentials for Bob"]);
    assert.equal(credentials.loadCredentials("b2"), null);
    assert.equal(existsSync(qrPath), false);
    assert.deepEqual(accounts.getActive().ownId, "a1");
    err.length = 0;
    const r2 = await run("logout", "--purge");
    assert.deepEqual(r2.err, ["  ✓ Logged out and purged credentials for a1"]);
});

test("status in JSON and human form", async () => {
    let r = await run("--json", "status");
    assert.deepEqual(JSON.parse(r.out), { loggedIn: false, ownId: null, activeAccount: null });
    out.length = 0;
    delete process.env.ZALO_JSON_MODE;
    r = await run("status");
    assert.deepEqual(r.err, ["  ● Not logged in"]);

    accounts.addAccount("a1", "Alice", "http://u:p@h:1");
    err.length = 0;
    r = await run("status");
    assert.deepEqual(r.err, ["  ● Not logged in", "  ● Active account: Alice (will auto-login on next command)"]);

    zc.__setSessionForTests(api("a1"), "a1");
    err.length = 0;
    r = await run("status");
    assert.deepEqual(r.err, ["  ✓ Logged in as a1", "  ● Account: Alice | Proxy: http://u:***@h:1"]);
    out.length = 0;
    r = await run("--json", "status");
    assert.equal(
        r.out,
        JSON.stringify(
            { loggedIn: true, ownId: "a1", activeAccount: { ownId: "a1", name: "Alice", proxy: "http://u:***@h:1" } },
            null,
            2,
        ),
    );
    zc.__setSessionForTests(api("a1"), "a1");
    rmSync(join(HOME, ".zalo-agent-cli"), { recursive: true, force: true });
    err.length = 0;
    r = await run("status");
    assert.deepEqual(r.err, ["  ✓ Logged in as a1"]);
});

test("whoami prints the profile, the raw object in JSON, or the error", async () => {
    let r = await run("whoami");
    assert.deepEqual(r.err, ["  ✗ Not logged in. Run: naota-zalo login"]);
    zc.__setSessionForTests(api("a1"), "a1");
    err.length = 0;
    r = await run("whoami");
    assert.deepEqual(r.err, ["  ● Name: Zalo Name", "  ● ID: a1", "  ● Phone: 0900"]);
    zc.__setSessionForTests(api("a1", { info: {} }), "own");
    err.length = 0;
    r = await run("whoami");
    assert.deepEqual(r.err, ["  ● Name: ?", "  ● ID: own", "  ● Phone: ?"]);
    zc.__setSessionForTests(api("a1"), "a1");
    r = await run("--json", "whoami");
    assert.deepEqual(JSON.parse(r.out), { profile: { displayName: "Zalo Name", userId: "a1", phoneNumber: "0900" } });
});

// ---------- account ----------

test("account list: empty, table, JSON with masked proxies", async () => {
    let r = await run("account", "list");
    assert.equal(r.out, "  No accounts. Use: naota-zalo account login");
    accounts.addAccount("a1", "Alice", "http://u:secret@h:1");
    accounts.addAccount("b2", "");
    out.length = 0;
    r = await run("account", "list");
    assert.deepEqual(r.out.split("\n"), [
        `  ${"Active".padEnd(8)} ${"Owner ID".padEnd(22)} ${"Name".padEnd(20)} Proxy`,
        `  ${"─".repeat(75)}`,
        `  ${"   ".padEnd(8)} ${"a1".padEnd(22)} ${"Alice".padEnd(20)} http://u:***@h:1`,
        `  ${"  ★".padEnd(8)} ${"b2".padEnd(22)} ${"".padEnd(20)} none`,
    ]);
    out.length = 0;
    r = await run("--json", "account", "list");
    assert.deepEqual(JSON.parse(r.out), [
        { ownId: "a1", name: "Alice", proxy: "http://u:***@h:1", active: false },
        { ownId: "b2", name: "", proxy: "none", active: true },
    ]);
});

test("account login: success line with and without proxy, failure without exit", async () => {
    stub.onQR = async (cb) => {
        cb({ type: 0, data: { image: PNG_B64 } });
        return api("333");
    };
    let r = await run("account", "login");
    assert.deepEqual(r.err.slice(0, 1), ["  ● Generating QR code... Scan with Zalo mobile app."]);
    assert.equal(r.err.at(-1), "  ✓ Account logged in: Zalo Name (333)");
    assert.deepEqual(stub.servers, [{ path: qrPath, port: undefined, argc: 1, closed: 1 }]);
    assert.deepEqual(savedCreds("333"), { imei: "IMEI", cookie: [{ key: "zpw" }], userAgent: "UA", language: "vi" });

    err.length = 0;
    stub.onQR = async () => api("444", { fail: "x" });
    r = await run("account", "login", "-p", "http://u:pw@h:5", "-n", "Two");
    assert.deepEqual(r.err, [
        "  ● Using proxy: http://u:***@h:5",
        "  ● Generating QR code... Scan with Zalo mobile app.",
        "  ✓ Account logged in: Two (444) via http://u:***@h:5",
    ]);
    assert.equal(accounts.getActive().ownId, "444");

    err.length = 0;
    stub.onQR = async () => api("555", { info: {} });
    r = await run("account", "login");
    assert.equal(r.err.at(-1), "  ✓ Account logged in: 555 (555)");

    err.length = 0;
    stub.onQR = async () => {
        throw new Error("timeout");
    };
    r = await run("--json", "account", "login");
    assert.deepEqual(r.err, ["  ● Generating QR code... Scan with Zalo mobile app.", "  ✗ Login failed: timeout"]);
    assert.equal(r.exitCode, null);
});

test("account switch: exact, partial match, not found, ambiguous, no credentials, failure", async () => {
    accounts.addAccount("100200", "Shop A", "http://u:pw@h:6");
    accounts.addAccount("100300", "Shop B");
    credentials.saveCredentials("100200", { imei: "A" });

    let r = await run("account", "switch", "100200");
    assert.deepEqual(r.err, [
        "  ● Switching to 100200 (Shop A)",
        "  ● Proxy: http://u:***@h:6",
        "  ✓ Switched to 100200",
    ]);
    assert.deepEqual(stub.made.at(-1).loginArg, { imei: "A" });
    assert.ok(stub.made.at(-1).opts.agent);
    assert.equal(accounts.getActive().ownId, "100200");

    err.length = 0;
    r = await run("account", "switch", "0200");
    assert.equal(r.err.at(-1), "  ✓ Switched to 100200");
    err.length = 0;
    r = await run("account", "switch", "Shop A");
    assert.equal(r.err.at(-1), "  ✓ Switched to 100200");

    err.length = 0;
    r = await run("account", "switch", "Shop");
    assert.deepEqual(r.err, ["  ✗ Account not found: Shop"]);
    err.length = 0;
    r = await run("account", "switch", "999");
    assert.deepEqual(r.err, ["  ✗ Account not found: 999"]);

    err.length = 0;
    r = await run("account", "switch", "100300");
    assert.deepEqual(r.err, ["  ✗ No credentials for 100300. Re-login needed."]);

    credentials.saveCredentials("100300", { imei: "B" });
    zc.__setSessionForTests(api("old"), "old");
    stub.onLogin = async () => {
        throw new Error("bad cookie");
    };
    err.length = 0;
    r = await run("account", "switch", "100300");
    assert.deepEqual(r.err, ["  ● Switching to 100300 (Shop B)", "  ✗ Switch failed: bad cookie"]);
    assert.equal(zc.isLoggedIn(), false);
    assert.equal(accounts.getActive().ownId, "100200");
    assert.equal(stub.made.at(-1).opts.agent, undefined);
});

test("account remove", async () => {
    accounts.addAccount("a1", "A");
    credentials.saveCredentials("a1", { imei: "x" });
    let r = await run("account", "remove", "a1");
    assert.deepEqual(r.err, ["  ✓ Account a1 removed"]);
    assert.equal(credentials.loadCredentials("a1"), null);
    err.length = 0;
    r = await run("account", "remove", "a1");
    assert.deepEqual(r.err, ["  ✗ Account not found: a1"]);
});

test("account info: none, human, JSON", async () => {
    let r = await run("account", "info");
    assert.deepEqual(r.err, ["  ● No active account."]);
    r = await run("--json", "account", "info");
    assert.equal(r.out, "null");
    accounts.addAccount("a1", "", "http://u:pw@h:7");
    out.length = 0;
    delete process.env.ZALO_JSON_MODE;
    r = await run("account", "info");
    assert.deepEqual(r.out.split("\n"), [
        "  Owner ID: a1",
        "  Name:     -",
        "  Proxy:    http://u:***@h:7",
        "  Active:   yes",
    ]);
    out.length = 0;
    r = await run("--json", "account", "info");
    assert.deepEqual(JSON.parse(r.out), { ownId: "a1", name: "", proxy: "http://u:***@h:7", active: true });
});

test("account export: errors, explicit id, active default and default output path", async () => {
    let r = await run("account", "export");
    assert.deepEqual(r.err, ["  ✗ No account found to export."]);
    err.length = 0;
    r = await run("account", "export", "zz");
    assert.deepEqual(r.err, ["  ✗ No account found to export."]);

    accounts.addAccount("a1", "Alice", "http://h:8");
    accounts.addAccount("b2", "");
    err.length = 0;
    r = await run("account", "export");
    assert.deepEqual(r.err, ["  ✗ No credentials for b2."]);

    credentials.saveCredentials("a1", { imei: "I", cookie: "C", userAgent: "U", language: "vi" });
    const target = join(HOME, "out.json");
    err.length = 0;
    r = await run("account", "export", "a1", "-o", target);
    const text = readFileSync(target, "utf-8");
    assert.equal(
        text,
        JSON.stringify(
            { imei: "I", cookie: "C", userAgent: "U", language: "vi", proxy: "http://h:8", ownId: "a1", name: "Alice" },
            null,
            2,
        ),
    );
    if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.deepEqual(r.err, [
        `  ✓ Exported to ${resolve(target)}`,
        "  ⚠ This file contains login credentials. Keep it secure and do not commit to git.",
        `  ● Import on another machine: naota-zalo login --credentials ${target}`,
    ]);

    credentials.saveCredentials("b2", { imei: "J" });
    const cwd = process.cwd();
    process.chdir(HOME);
    try {
        err.length = 0;
        r = await run("account", "export");
    } finally {
        process.chdir(cwd);
    }
    assert.deepEqual(JSON.parse(readFileSync(join(HOME, "zalo-creds.json"), "utf-8")), {
        imei: "J",
        proxy: null,
        ownId: "b2",
        name: "",
    });
    assert.equal(r.err[0], `  ✓ Exported to ${resolve(HOME, "zalo-creds.json")}`);
    assert.equal(r.err[2], "  ● Import on another machine: naota-zalo login --credentials ./zalo-creds.json");
});
