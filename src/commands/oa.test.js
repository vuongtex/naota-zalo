/**
 * Characterization test for the `oa` command tree.
 *
 * Each case drives one `naota-zalo oa ...` command line through a fresh commander program
 * while the OA client's HTTP layer is replaced by a recorder. What the command sent
 * (url, method, headers, body) and what it printed (stdout and stderr) are compared
 * with a golden file recorded once from the pre-rewrite code.
 *
 * Re-record the golden file only on purpose: `OA_GOLDEN_WRITE=1 node --test src/commands/oa.test.js`.
 *
 * The home folder is moved to a temp dir before any module of the CLI is imported,
 * so the real ~/.zalo-agent and ~/.zalo-agent-cli are never read or written.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const sandbox = fs.mkdtempSync(join(tmpdir(), "nz-oa-cmd-"));
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;
process.env.FORCE_COLOR = "0";

const goldenPath = join(dirname(fileURLToPath(import.meta.url)), "oa.test.golden.json");
const credsFile = join(sandbox, ".zalo-agent", "oa-credentials.json");

let client;
let registerOACommands;
let Command;
let sent = [];
let replies = [];

function describeBody(body) {
    if (body === undefined || body === null) return null;
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) return { form: body.toString() };
    if (typeof body.entries === "function") {
        const parts = [];
        for (const [key, value] of body.entries()) {
            parts.push(typeof value === "string" ? [key, value] : [key, value.name, value.type, value.size]);
        }
        return { multipart: parts };
    }
    return { other: String(body) };
}

function recorder(url, opts = {}) {
    sent.push({ url, method: opts.method, headers: opts.headers, body: describeBody(opts.body) });
    const reply = replies.length ? replies.shift() : { error: 0, message: "Success" };
    const raw = typeof reply === "string" ? reply : JSON.stringify(reply);
    return Promise.resolve({
        status: 200,
        text: () => Promise.resolve(raw),
        json: () => Promise.resolve(JSON.parse(raw)),
    });
}

/** Swap temp folder paths for stable placeholders, everywhere inside a recorded value. */
function clean(value) {
    if (typeof value === "string") {
        return value.split(sample).join("<FILES>").split(sandbox).join("<HOME>").replace(/\\/g, "/");
    }
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));
    }
    return value;
}

/** Run one command line and capture what it sent and printed. */
async function run(argv, { cannedReplies = [], creds } = {}) {
    fs.mkdirSync(dirname(credsFile), { recursive: true });
    if (creds === null) fs.rmSync(credsFile, { force: true });
    else fs.writeFileSync(credsFile, JSON.stringify(creds || { default: { accessToken: "tok-default" } }));

    sent = [];
    replies = [...cannedReplies];
    const out = [];
    const err = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => out.push(a.join(" "));
    console.error = (...a) => err.push(a.join(" "));
    let thrown = null;
    try {
        const program = new Command();
        program.name("naota-zalo").option("--json", "json").exitOverride();
        registerOACommands(program);
        await program.parseAsync(["node", "naota-zalo", ...argv]);
    } catch (e) {
        thrown = e.message;
    } finally {
        console.log = origLog;
        console.error = origErr;
    }
    let savedCreds = null;
    if (fs.existsSync(credsFile)) {
        savedCreds = JSON.parse(fs.readFileSync(credsFile, "utf8"));
        for (const entry of Object.values(savedCreds)) if (entry?.updatedAt) entry.updatedAt = "<time>";
    }
    return clean(JSON.parse(JSON.stringify({ sent, stdout: out, stderr: err, thrown, savedCreds })));
}

const sample = fs.mkdtempSync(join(tmpdir(), "nz-oa-files-"));
const pngPath = join(sample, "pic.png");
const pdfPath = join(sample, "doc.pdf");
fs.writeFileSync(pngPath, Buffer.from("89504e470d0a1a0a", "hex"));
fs.writeFileSync(pdfPath, "%PDF-1.4 tiny");

const fullCreds = {
    default: { appId: "app1", secretKey: "sec1", accessToken: "old", refreshToken: "r-old" },
    shop2: { accessToken: "tok-shop2" },
};

const cases = [
    ["setup", ["oa", "setup", "abc-token"], { creds: null }],
    ["setup json multi-oa", ["--json", "oa", "setup", "t2", "--oa-id", "shop9"]],
    [
        "refresh ok",
        ["oa", "refresh"],
        { creds: fullCreds, cannedReplies: [{ access_token: "new", refresh_token: "r-new", expires_in: 7200 }] },
    ],
    [
        "refresh json",
        ["--json", "oa", "refresh"],
        { creds: fullCreds, cannedReplies: [{ access_token: "n", refresh_token: "r", expires_in: 90000 }] },
    ],
    [
        "refresh token error",
        ["oa", "refresh"],
        { creds: fullCreds, cannedReplies: [{ error: -14014, error_name: "bad_refresh" }] },
    ],
    ["refresh missing creds", ["oa", "refresh"]],
    [
        "whoami",
        ["oa", "whoami"],
        { cannedReplies: [{ error: 0, data: { name: "Shop", oa_id: "42", description: "Hi", num_follower: 0 } }] },
    ],
    ["whoami bare", ["oa", "whoami", "--oa-id", "shop2"], { creds: fullCreds, cannedReplies: [{ error: 0 }] }],
    ["whoami json", ["--json", "oa", "whoami"], { cannedReplies: [{ error: 0, data: { name: "Shop" } }] }],
    ["whoami not configured", ["oa", "whoami"], { creds: null }],
    ["msg text", ["oa", "msg", "text", "u1", "hello there"]],
    ["msg text promo json", ["--json", "oa", "msg", "text", "u1", "sale", "-m", "promotion"]],
    ["msg text bad type", ["oa", "msg", "text", "u1", "x", "--msg-type", "spam"]],
    [
        "msg text api error",
        ["oa", "msg", "text", "u1", "x"],
        { cannedReplies: [{ error: -213, message: "User not followed" }] },
    ],
    ["msg image url", ["oa", "msg", "image", "u1", "--image-url", "https://x/y.png"]],
    ["msg image id", ["oa", "msg", "image", "u1", "--image-id", "att9", "-m", "transaction"]],
    ["msg image none", ["oa", "msg", "image", "u1"]],
    ["msg file token", ["oa", "msg", "file", "u1", "ftok"]],
    ["msg file nothing", ["oa", "msg", "file", "u1"]],
    [
        "msg file upload",
        ["oa", "msg", "file", "u1", "--file", pdfPath],
        {
            cannedReplies: [
                { error: 0, data: { token: "up-1" } },
                { error: 0, data: { message_id: "m1" } },
            ],
        },
    ],
    [
        "msg file upload json",
        ["--json", "oa", "msg", "file", "u1", "-f", pdfPath],
        {
            cannedReplies: [
                { error: 0, data: { token: "up-2" } },
                { error: 0, data: { message_id: "m2" } },
            ],
        },
    ],
    [
        "msg file upload send fails",
        ["oa", "msg", "file", "u7", "--file", pdfPath],
        {
            cannedReplies: [
                { error: 0, data: { token: "up-3" } },
                { error: -230, message: "window closed" },
            ],
        },
    ],
    ["msg file missing local", ["oa", "msg", "file", "u1", "--file", join(sample, "nope.pdf")]],
    ["msg list", ["oa", "msg", "list", "u1", '[{"title":"A","subtitle":"B"}]']],
    ["msg list bad json", ["oa", "msg", "list", "u1", "[oops"]],
    ["msg status", ["oa", "msg", "status", "mid1"], { cannedReplies: [{ error: 0, data: { status: "seen" } }] }],
    ["msg status raw", ["oa", "msg", "status", "mid1"], { cannedReplies: [{ error: 0, data: { other: 1 } }] }],
    [
        "follower info",
        ["oa", "follower", "info", "u1"],
        { cannedReplies: [{ error: 0, data: { display_name: "An", user_id: "u1", user_id_by_app: "a1" } }] },
    ],
    ["follower info bare", ["oa", "follower", "info", "u1"], { cannedReplies: [{ error: 0, data: { name: "Bo" } }] }],
    [
        "follower list",
        ["oa", "follower", "list", "--offset", "5", "--count", "2"],
        {
            cannedReplies: [
                { error: 0, data: { total: 9, users: [{ user_id: "a", display_name: "A" }, { user_id: "b" }] } },
            ],
        },
    ],
    [
        "follower list followers key",
        ["oa", "follower", "list"],
        { cannedReplies: [{ error: 0, data: { followers: [{ user_id: "c" }] } }] },
    ],
    ["follower update", ["oa", "follower", "update", "u1", '{"name":"N","phone":"1"}']],
    [
        "tag list",
        ["oa", "tag", "list"],
        { cannedReplies: [{ error: 0, data: { tags: [{ name: "vip", count: 3 }, { name: "new" }] } }] },
    ],
    ["tag list top", ["oa", "tag", "list"], { cannedReplies: [{ error: 0, tags: [{ name: "x" }] }] }],
    ["tag assign", ["oa", "tag", "assign", "u1", "vip"]],
    ["tag remove", ["oa", "tag", "remove", "vip"]],
    ["tag untag", ["oa", "tag", "untag", "u1", "vip"]],
    [
        "upload image",
        ["oa", "upload", "image", pngPath],
        { cannedReplies: [{ error: 0, data: { attachment_id: "img-1" } }] },
    ],
    ["upload image no id", ["oa", "upload", "image", pngPath], { cannedReplies: [{ error: 0, data: {} }] }],
    [
        "upload image json",
        ["--json", "oa", "upload", "image", pngPath],
        { cannedReplies: [{ error: 0, attachment_id: "img-2" }] },
    ],
    ["upload file", ["oa", "upload", "file", pdfPath], { cannedReplies: [{ error: 0, data: { token: "ft-1" } }] }],
    ["upload file no token", ["oa", "upload", "file", pdfPath], { cannedReplies: [{ error: 0 }] }],
    ["upload file html reply", ["oa", "upload", "file", pdfPath], { cannedReplies: ["<html>bad gateway</html>"] }],
    ["conv recent", ["oa", "conv", "recent", "--count", "3"], { cannedReplies: [{ error: 0, data: [{}, {}] }] }],
    ["conv recent object", ["oa", "conv", "recent"], { cannedReplies: [{ error: 0, data: { x: 1 } }] }],
    ["conv history", ["oa", "conv", "history", "u1", "--offset", "4"], { cannedReplies: [{ error: 0, data: [{}] }] }],
    ["conv history empty", ["oa", "conv", "history", "u1"], { cannedReplies: [{ error: 0 }] }],
    ["menu", ["oa", "menu", '{"buttons":[]}']],
    ["menu bad json", ["oa", "menu", "{"]],
    ["article create", ["oa", "article", "create", '{"title":"T"}']],
    [
        "article list",
        ["oa", "article", "list", "--limit", "2"],
        { cannedReplies: [{ error: 0, data: { articles: [{ id: "a1", title: "T" }, { id: "a2" }] } }] },
    ],
    [
        "article detail",
        ["oa", "article", "detail", "a1"],
        { cannedReplies: [{ error: 0, data: { title: "T", status: "show" } }] },
    ],
    ["article detail bare", ["oa", "article", "detail", "a1"], { cannedReplies: [{ error: 0 }] }],
    ["store product-create", ["oa", "store", "product-create", '{"name":"P"}']],
    [
        "store product-list",
        ["oa", "store", "product-list", "--offset", "1"],
        { cannedReplies: [{ error: 0, data: { products: [{ id: "p1", name: "P" }, { id: "p2" }] } }] },
    ],
    [
        "store product-info",
        ["oa", "store", "product-info", "p1"],
        { cannedReplies: [{ error: 0, data: { name: "P", price: 1000 } }] },
    ],
    ["store product-info bare", ["oa", "store", "product-info", "p1"], { cannedReplies: [{ error: 0 }] }],
    ["store category-create", ["oa", "store", "category-create", '{"name":"C"}']],
    [
        "store category-list",
        ["oa", "store", "category-list"],
        { cannedReplies: [{ error: 0, data: { categories: [{ id: "c1", name: "C" }, { id: "c2" }] } }] },
    ],
    ["store order-create", ["oa", "store", "order-create", '{"items":[]}']],
    [
        "store order-create json",
        ["--json", "oa", "store", "order-create", '{"items":[1]}', "--oa-id", "shop2"],
        { creds: fullCreds },
    ],
    ["store order-create bad json", ["oa", "store", "order-create", "nope"]],
];

before(async () => {
    ({ Command } = await import("commander"));
    client = await import("../core/oa-client.js");
    client.setHttpClient(recorder);
    ({ registerOACommands } = await import("./oa.js"));
});

after(() => {
    client?.setHttpClient(null);
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
    fs.rmSync(sample, { recursive: true, force: true });
});

test("oa command tree registers login, init and listen alongside the REST commands", async () => {
    const program = new Command();
    program.option("--json");
    registerOACommands(program);
    const oa = program.commands.find((c) => c.name() === "oa");
    const names = oa.commands.map((c) => c.name()).sort();
    for (const n of [
        "login",
        "refresh",
        "setup",
        "whoami",
        "msg",
        "follower",
        "tag",
        "upload",
        "conv",
        "menu",
        "article",
        "store",
        "listen",
        "init",
    ]) {
        assert.ok(names.includes(n), `missing oa ${n}`);
    }
    const login = oa.commands.find((c) => c.name() === "login");
    const flags = Object.fromEntries(login.options.map((o) => [o.long, [o.defaultValue, !!o.mandatory]]));
    assert.deepEqual(flags, {
        "--app-id": [undefined, true],
        "--secret": [undefined, true],
        "--port": ["3456", false],
        "--callback-host": [undefined, false],
        "--oa-id": ["default", false],
    });
});

// Node 22 adds " (line 1 column 2)" to JSON.parse errors, Node 20 does not: compare without it.
const sameOnEveryNode = (v) => JSON.parse(JSON.stringify(v ?? null).replace(/ \(line \d+ column \d+\)/g, ""));
test("oa subcommands send and print exactly what the recorded run did", async () => {
    const results = {};
    for (const [name, argv, opts] of cases) results[name] = await run(argv, opts);

    if (process.env.OA_GOLDEN_WRITE === "1") {
        fs.writeFileSync(goldenPath, JSON.stringify(results, null, 2) + "\n");
        return;
    }
    const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8"));
    assert.deepEqual(Object.keys(results), Object.keys(golden));
    for (const name of Object.keys(golden))
        assert.deepEqual(sameOnEveryNode(results[name]), sameOnEveryNode(golden[name]), `case "${name}"`);
});
