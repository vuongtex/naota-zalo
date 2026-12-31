/**
 * What rename, delete and the other per-chat commands really put on the wire. The fake API of the other tests
 * accepts any method with any argument order, which is how a swapped rename and a delete through a method that
 * does not exist went unnoticed. Here the real zca-js request builders run; only the HTTP call is replaced, and
 * the encrypted `params` are decrypted again to look at them. No network, throwaway home folder.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Command } from "commander";

const HOME = mkdtempSync(join(tmpdir(), "nz-wire-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const DATA = join(HOME, ".zalo-agent-cli");
mkdirSync(DATA);

const { __setSessionForTests, clearSession } = await import("../core/zalo-client.js");
const { registerConvCommands } = await import("./conv.js");
const { registerGroupCommands } = await import("./group.js");
const { registerFriendCommands } = await import("./friend.js");
const { registerMsgCommands } = await import("./msg.js");

const APIS = join(dirname(fileURLToPath(import.meta.resolve("zca-js"))), "apis");
const KEY = Buffer.alloc(16, 7);
const HOSTS = new Proxy({}, { get: (_t, name) => [`https://${String(name)}.test`] });

let requests;
let groupHistory;
let uploadError;

function decrypt(text) {
    const d = createDecipheriv("aes-128-cbc", KEY, Buffer.alloc(16));
    return JSON.parse(d.update(text, "base64", "utf8") + d.final("utf8"));
}

/** What Zalo answers to every request: an encrypted, empty success. */
const cipher = createCipheriv("aes-128-cbc", KEY, Buffer.alloc(16));
const ANSWER = cipher.update('{"error_code":0,"data":{}}', "utf8", "base64") + cipher.final("base64");

/** An API whose methods are the real zca-js ones; a name zca-js does not have is undefined, as in real life. */
async function realApi() {
    const ctx = {
        secretKey: KEY.toString("base64"),
        uid: "999",
        imei: "IMEI",
        userAgent: "UA",
        API_TYPE: 30,
        API_VERSION: 685,
        cookie: { getCookieString: async () => "" },
        settings: { features: { sharefile: { max_file: 50, max_size_share_file_v3: 1024 } } },
        options: {
            logging: false,
            polyfill: async (url, init) => {
                const u = new URL(url);
                const params = init.body ? init.body.get("params") : u.searchParams.get("params");
                requests.push({ path: u.pathname, params: decrypt(params) });
                // Anything readable will do as an answer; the request is what matters here.
                return { ok: true, headers: new Headers(), json: async () => ({ error_code: 0, data: ANSWER }) };
            },
        },
    };
    const base = { zpwServiceMap: HOSTS };
    for (const name of [
        "changeGroupName",
        "deleteChat",
        "setMute",
        "getAliasList",
        "lastOnline",
        "addUnreadMark",
        "sendMessage",
    ]) {
        const file = join(APIS, `${name}.js`);
        assert.ok(existsSync(file), `zca-js has no ${name}`);
        base[name] = (await import(pathToFileURL(file).href))[`${name}Factory`](ctx, base);
    }
    // The upload itself is not under test: every file comes back as an uploaded picture.
    base.uploadAttachment = async (files) => {
        if (uploadError) throw uploadError;
        return files.map((_f, i) => ({ fileType: "image", photoId: i + 1, normalUrl: "n", hdUrl: "h", totalSize: 1 }));
    };
    base.getCloudMessage = async (id) => groupHistory(id);
    return base;
}

const run = async (...argv) => {
    const program = new Command().option("--json").exitOverride();
    const groups = [registerConvCommands, registerGroupCommands, registerFriendCommands, registerMsgCommands];
    for (const register of groups) register(program);
    __setSessionForTests(await realApi(), "999");
    const errors = [];
    const { error, log } = console;
    console.error = (...a) => errors.push(a.join(" "));
    console.log = () => {};
    try {
        await program.parseAsync(["node", "x", "--json", ...argv]);
    } finally {
        Object.assign(console, { error, log });
        clearSession();
    }
    return errors.join("\n");
};

const keep = (...rows) =>
    writeFileSync(join(DATA, "history.jsonl"), rows.map((r) => JSON.stringify(r) + "\n").join(""));
const row = (threadId, threadType, n, over = {}) => ({
    msgId: `m${n}`,
    cliMsgId: `c${n}`,
    threadId,
    threadType,
    senderId: "555",
    timestamp: n * 1000,
    ...over,
});

beforeEach(() => {
    requests = [];
    uploadError = null;
    groupHistory = () => ({ groupMsgs: [] });
    rmSync(join(DATA, "history.jsonl"), { force: true });
});
after(() => rmSync(HOME, { recursive: true, force: true }));

test("group rename: the group id goes in grid and the new name in gname", async () => {
    await run("group", "rename", "123", "Tên mới");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].params.grid, "123");
    assert.equal(requests[0].params.gname, "Tên mới");
});

test("conv delete (person): asks for that thread only, up to its newest known message", async () => {
    keep(row("42", "dm", 1), row("77", "dm", 9), row("42", "dm", 3), row("42", "dm", 2), row("42", "group", 8));
    await run("conv", "delete", "42");
    assert.equal(requests.length, 1);
    const { path, params } = requests[0];
    assert.match(path, /\/message\/deleteconver$/);
    assert.equal(params.toid, "42");
    assert.equal(params.grid, undefined);
    assert.equal(params.onlyMe, 1);
    assert.deepEqual(params.conver, { ownerId: "555", cliMsgId: "c3", globalMsgId: "m3" });
});

test("conv delete (group): a newer message from Zalo wins, one of another group is ignored", async () => {
    keep(row("42", "group", 3), row("42", "dm", 50));
    const msg = (idTo, n) => ({
        data: { idTo, msgId: `m${n}`, cliMsgId: `c${n}`, uidFrom: "777", ts: String(n * 1000) },
    });
    groupHistory = () => ({ groupMsgs: [msg("42", 5), msg("43", 60), msg("42", 4)] });
    await run("conv", "delete", "42", "-t", "1");
    assert.equal(requests.length, 1);
    assert.match(requests[0].path, /\/group\/deleteconver$/);
    assert.equal(requests[0].params.grid, "42");
    assert.deepEqual(requests[0].params.conver, { ownerId: "777", cliMsgId: "c5", globalMsgId: "m5" });
});

test("conv delete (group): Zalo refusing the history request falls back to the saved one", async () => {
    keep(row("42", "group", 3));
    groupHistory = () => {
        throw new Error("no");
    };
    await run("conv", "delete", "42", "-t", "1");
    assert.equal(requests[0].params.conver.globalMsgId, "m3");
});

test("conv delete sends nothing and says why when no usable last message is known", async () => {
    // Another chat, the wrong kind, a message without its client id, one without a sender.
    keep(
        row("43", "dm", 1),
        row("42", "group", 2),
        row("42", "dm", 3, { cliMsgId: null }),
        row("42", "dm", 4, { senderId: null }),
    );
    assert.match(await run("conv", "delete", "42"), /✗ Conversation not deleted: Zalo needs its last message/);
    rmSync(join(DATA, "history.jsonl"));
    assert.match(await run("conv", "delete", "42"), /✗ Conversation not deleted/);
    assert.deepEqual(requests, []);
});

test("conv delete refuses a thread type that is neither person nor group", async () => {
    keep(row("42", "group", 3));
    assert.match(await run("conv", "delete", "42", "-t", "2"), /Invalid thread type/);
    assert.match(await run("conv", "delete", "42", "-t", "x"), /Invalid thread type/);
    assert.deepEqual(requests, []);
});

test("friend alias-list: count and page arrive as the numbers typed", async () => {
    await run("friend", "alias-list", "-c", "100", "-p", "2");
    assert.equal(requests[0].params.count, 100);
    assert.equal(requests[0].params.page, 2);
});

test("conv mute, unmute, unread and friend last-online name the right chat", async () => {
    await run("conv", "mute", "42", "-t", "1", "-d", "3600");
    await run("conv", "unmute", "42");
    await run("conv", "unread", "42");
    await run("friend", "last-online", "42");
    const [mute, unmute, unread, seen] = requests.map((r) => r.params);
    assert.deepEqual([mute.toid, mute.duration, mute.action, mute.muteType], ["42", 3600, 1, 2]);
    assert.deepEqual([unmute.toid, unmute.action, unmute.muteType], ["42", 3, 1]);
    assert.match(JSON.stringify(unread), /42/);
    assert.equal(seen.uid, "42");
});

test("send-image --mention: the tag travels on the single picture of a group", async () => {
    await run("msg", "send-image", "123", "a.png", "-t", "1", "-m", "@An xem nhé", "--mention", "0:U1:3");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].params.desc, "@An xem nhé");
    assert.deepEqual(JSON.parse(requests[0].params.mentionInfo), [{ pos: 0, uid: "U1", len: 3, type: 0 }]);
});

test("send-image --mention with two pictures: the caption goes first and carries the tag once", async () => {
    await run("msg", "send-image", "123", "a.png", "b.png", "-t", "1", "-m", "@An xem nhé", "--mention", "0:U1:3");
    assert.equal(requests.length, 3);
    assert.equal(requests[0].params.message, "@An xem nhé");
    assert.deepEqual(JSON.parse(requests[0].params.mentionInfo), [{ pos: 0, uid: "U1", len: 3, type: 0 }]);
    for (const picture of requests.slice(1))
        assert.deepEqual([picture.params.desc, picture.params.mentionInfo], ["", undefined]);
});

test("two pictures whose upload fails: the caption is out, and the error says so", async () => {
    uploadError = new Error("Upload refused");
    const errors = await run("msg", "send-image", "123", "a.png", "b.png", "-t", "1", "-m", "Mẫu mới");
    assert.deepEqual(
        requests.map((r) => r.params.message),
        ["Mẫu mới"],
    );
    assert.match(
        errors,
        /Caption: delivered\. Files: not delivered\. Send only the files again.*Cause: Upload refused/,
    );
});

test("one picture whose upload fails: nothing is out, and the error is Zalo's own", async () => {
    uploadError = new Error("Upload refused");
    const errors = await run("msg", "send-image", "123", "a.png", "-m", "Mẫu mới");
    assert.deepEqual(requests, []);
    assert.equal(errors.trim(), "✗ Upload refused");
});
