/**
 * Characterization of every outgoing OA request and the credentials file.
 *
 * Recorded against the code as it shipped, then kept green across the rewrite:
 * each exported call must keep its URL, method, headers and body exactly.
 * The home directory points at a throwaway folder before the module loads, so
 * the real ~/.zalo-agent is never read or written.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const sandbox = fs.mkdtempSync(join(tmpdir(), "oa-requests-"));
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;

const credsPath = join(sandbox, ".zalo-agent", "oa-credentials.json");
const oa = await import("./oa-client.js");

const seen = [];
let nextReply = null;

oa.setHttpClient((url, opts) => {
    seen.push({ url, opts });
    const reply = nextReply ?? { status: 200, body: '{"error":0,"data":{"ok":true}}' };
    nextReply = null;
    return Promise.resolve({
        status: reply.status,
        text: () => Promise.resolve(reply.body),
        json: () => Promise.resolve(JSON.parse(reply.body)),
    });
});

test.after(() => {
    oa.setHttpClient(null);
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
});

function lastRequest() {
    return seen[seen.length - 1];
}

const V3 = "https://openapi.zalo.me/v3.0/oa";
const V2 = "https://openapi.zalo.me/v2.0/oa";
const TOKEN = "tok-main";
const jsonHeaders = { access_token: TOKEN, "Content-Type": "application/json" };

test("credentials file: no file means null everywhere", () => {
    assert.equal(fs.existsSync(credsPath), false);
    assert.equal(oa.loadOACreds(), null);
    assert.equal(oa.loadOAToken(), null);
});

test("credentials file: save merges per OA id and stamps updatedAt", () => {
    oa.saveOACreds({ appId: "app-1", secretKey: "sec-1" });
    oa.saveOAToken(TOKEN);
    oa.saveOACreds({ accessToken: "tok-other" }, "other");

    const raw = fs.readFileSync(credsPath, "utf8");
    const stored = JSON.parse(raw);
    assert.equal(raw, JSON.stringify(stored, null, 2));
    assert.deepEqual(Object.keys(stored), ["default", "other"]);
    assert.deepEqual(Object.keys(stored.default), ["appId", "secretKey", "updatedAt", "accessToken"]);
    assert.equal(stored.default.appId, "app-1");
    assert.equal(stored.default.accessToken, TOKEN);
    assert.ok(!Number.isNaN(Date.parse(stored.default.updatedAt)));
    assert.equal(oa.loadOAToken(), TOKEN);
    assert.equal(oa.loadOAToken("other"), "tok-other");
    assert.equal(oa.loadOACreds("missing"), null);
    assert.equal(oa.loadOAToken("missing"), null);
    if (process.platform !== "win32") assert.equal(fs.statSync(credsPath).mode & 0o777, 0o600);
});

test("getOAuthUrl builds the permission link", () => {
    assert.equal(
        oa.getOAuthUrl("app-1"),
        "https://oauth.zaloapp.com/v4/oa/permission?app_id=app-1&redirect_uri=http%3A%2F%2Flocalhost%3A3456%2Fcallback",
    );
    assert.equal(
        oa.getOAuthUrl("a b", "https://x.io/cb?q=1"),
        "https://oauth.zaloapp.com/v4/oa/permission?app_id=a+b&redirect_uri=https%3A%2F%2Fx.io%2Fcb%3Fq%3D1",
    );
});

test("exchangeCode posts the form and returns parsed json", async () => {
    nextReply = { status: 200, body: '{"access_token":"A","refresh_token":"R"}' };
    const out = await oa.exchangeCode("code-1", "app-1", "sec-1");
    assert.deepEqual(out, { access_token: "A", refresh_token: "R" });
    const { url, opts } = lastRequest();
    assert.equal(url, "https://oauth.zaloapp.com/v4/oa/access_token");
    assert.deepEqual(Object.keys(opts), ["method", "headers", "body"]);
    assert.equal(opts.method, "POST");
    assert.deepEqual(opts.headers, { "Content-Type": "application/x-www-form-urlencoded", secret_key: "sec-1" });
    assert.ok(opts.body instanceof URLSearchParams);
    assert.equal(
        opts.body.toString(),
        "code=code-1&app_id=app-1&grant_type=authorization_code&redirect_uri=http%3A%2F%2Flocalhost%3A3456%2Fcallback",
    );

    await oa.exchangeCode("c", "a", "s", "http://h/cb");
    assert.equal(lastRequest().opts.body.get("redirect_uri"), "http://h/cb");
});

test("refreshAccessToken posts the refresh form and returns parsed json", async () => {
    nextReply = { status: 200, body: '{"error":-1}' };
    const out = await oa.refreshAccessToken("ref-1", "app-1", "sec-1");
    assert.deepEqual(out, { error: -1 });
    const { url, opts } = lastRequest();
    assert.equal(url, "https://oauth.zaloapp.com/v4/oa/access_token");
    assert.equal(opts.method, "POST");
    assert.deepEqual(opts.headers, { "Content-Type": "application/x-www-form-urlencoded", secret_key: "sec-1" });
    assert.equal(opts.body.toString(), "refresh_token=ref-1&app_id=app-1&grant_type=refresh_token");
});

const media = { type: "template", payload: { template_type: "media", elements: [] } };

const cases = [
    [
        "sendText",
        () => oa.sendText("u1", "hi"),
        "POST",
        `${V3}/message/cs`,
        { recipient: { user_id: "u1" }, message: { text: "hi" } },
    ],
    [
        "sendText promotion",
        () => oa.sendText("u1", "hi", "promotion"),
        "POST",
        `${V3}/message/promotion`,
        { recipient: { user_id: "u1" }, message: { text: "hi" } },
    ],
    [
        "sendImage url",
        () => oa.sendImage("u1", { imageUrl: "http://i/x.png", imageId: "ignored" }),
        "POST",
        `${V3}/message/cs`,
        {
            recipient: { user_id: "u1" },
            message: {
                attachment: {
                    ...media,
                    payload: {
                        ...media.payload,
                        elements: [{ media_type: "image", url: "http://i/x.png" }],
                    },
                },
            },
        },
    ],
    [
        "sendImage id",
        () => oa.sendImage("u1", { imageId: "att-1" }, "transaction"),
        "POST",
        `${V3}/message/transaction`,
        {
            recipient: { user_id: "u1" },
            message: {
                attachment: {
                    ...media,
                    payload: {
                        ...media.payload,
                        elements: [{ media_type: "image", attachment_id: "att-1" }],
                    },
                },
            },
        },
    ],
    [
        "sendFile",
        () => oa.sendFile("u1", "ft"),
        "POST",
        `${V3}/message/cs`,
        { recipient: { user_id: "u1" }, message: { attachment: { type: "file", payload: { token: "ft" } } } },
    ],
    [
        "sendList",
        () => oa.sendList("u1", [{ title: "T" }]),
        "POST",
        `${V3}/message/cs`,
        {
            recipient: { user_id: "u1" },
            message: {
                attachment: { type: "template", payload: { template_type: "list", elements: [{ title: "T" }] } },
            },
        },
    ],
    ["getMessageStatus", () => oa.getMessageStatus("m1"), "GET", `${V3}/message/status?message_id=m1`],
    ["getOAProfile", () => oa.getOAProfile(), "GET", `${V2}/getoa`],
    ["getFollowerInfo", () => oa.getFollowerInfo("u1"), "GET", `${V3}/user/detail?user_id=u1`],
    ["getFollowers default", () => oa.getFollowers(), "GET", `${V3}/user/getlist?offset=0&count=50`],
    ["getFollowers paged", () => oa.getFollowers(5, 7), "GET", `${V3}/user/getlist?offset=5&count=7`],
    [
        "updateFollowerInfo",
        () => oa.updateFollowerInfo("u1", { name: "N", user_id: "x" }),
        "POST",
        `${V3}/user/update`,
        { user_id: "x", name: "N" },
    ],
    ["getTags", () => oa.getTags(), "GET", `${V2}/tag/gettagsofoa`],
    ["assignTag", () => oa.assignTag("u1", "vip"), "POST", `${V3}/tag/taguser`, { user_id: "u1", tag_name: "vip" }],
    ["removeTag", () => oa.removeTag("vip"), "POST", `${V3}/tag/rmtag`, { tag_name: "vip" }],
    [
        "removeFollowerFromTag",
        () => oa.removeFollowerFromTag("u1", "vip"),
        "POST",
        `${V3}/tag/rmfollowerfromtag`,
        { user_id: "u1", tag_name: "vip" },
    ],
    ["getRecentChat default", () => oa.getRecentChat(), "GET", `${V2}/listrecentchat?offset=0&count=10`],
    ["getRecentChat paged", () => oa.getRecentChat(3, 4), "GET", `${V2}/listrecentchat?offset=3&count=4`],
    [
        "getConversation default",
        () => oa.getConversation("u1"),
        "GET",
        `${V2}/conversation?user_id=u1&offset=0&count=10`,
    ],
    [
        "getConversation paged",
        () => oa.getConversation("u1", 2, 9),
        "GET",
        `${V2}/conversation?user_id=u1&offset=2&count=9`,
    ],
    ["updateMenu", () => oa.updateMenu({ menu: 1 }), "POST", `${V3}/menu`, { menu: 1 }],
    ["createArticle", () => oa.createArticle({ title: "A" }), "POST", `${V3}/article/create`, { title: "A" }],
    ["getArticleList default", () => oa.getArticleList(), "GET", `${V3}/article/getlist?offset=0&limit=10`],
    ["getArticleList paged", () => oa.getArticleList(1, 2), "GET", `${V3}/article/getlist?offset=1&limit=2`],
    ["getArticleDetail", () => oa.getArticleDetail("a1"), "GET", `${V3}/article/getdetail?id=a1`],
    ["createProduct", () => oa.createProduct({ name: "P" }), "POST", `${V3}/store/product/create`, { name: "P" }],
    [
        "getProductList default",
        () => oa.getProductList(),
        "GET",
        `${V3}/store/product/getproductofoa?offset=0&limit=10`,
    ],
    [
        "getProductList paged",
        () => oa.getProductList(4, 8),
        "GET",
        `${V3}/store/product/getproductofoa?offset=4&limit=8`,
    ],
    ["getProductInfo", () => oa.getProductInfo("p1"), "GET", `${V3}/store/product/getproduct?id=p1`],
    ["createCategory", () => oa.createCategory({ name: "C" }), "POST", `${V3}/store/category/create`, { name: "C" }],
    ["getCategoryList", () => oa.getCategoryList(), "GET", `${V3}/store/category/getcategoryofoa`],
    ["createOrder", () => oa.createOrder({ id: 1 }), "POST", `${V3}/store/order/create`, { id: 1 }],
    ["updateMenu without body", () => oa.updateMenu(undefined), "POST", `${V3}/menu`],
];

for (const [name, call, method, url, body] of cases) {
    test(`request shape: ${name}`, async () => {
        const out = await call();
        assert.deepEqual(out, { error: 0, data: { ok: true } });
        const req = lastRequest();
        assert.equal(req.url, url);
        const expected = { method, headers: jsonHeaders };
        if (body !== undefined) expected.body = JSON.stringify(body);
        assert.deepEqual(req.opts, expected);
        if (body !== undefined) assert.equal(req.opts.body, JSON.stringify(body));
    });
}

test("the oaId argument selects which stored token is sent", async () => {
    await oa.sendText("u1", "hi", "cs", "other");
    assert.equal(lastRequest().opts.headers.access_token, "tok-other");
    await oa.getFollowers(0, 1, "other");
    assert.equal(lastRequest().opts.headers.access_token, "tok-other");
    await oa.createOrder({}, "other");
    assert.equal(lastRequest().opts.headers.access_token, "tok-other");
});

test("uploads send multipart with only the access token header", async () => {
    const file = join(sandbox, "pic.jpg");
    fs.writeFileSync(file, "jpg");
    await oa.uploadImage(file, "other");
    const { url, opts } = lastRequest();
    assert.equal(url, `${V2}/upload/image`);
    assert.deepEqual(Object.keys(opts), ["method", "headers", "body"]);
    assert.deepEqual(opts.headers, { access_token: "tok-other" });
    assert.ok(opts.body instanceof FormData);
});

test("uploadAndSendFile returns upload, token and send result", async () => {
    const file = join(sandbox, "a.txt");
    fs.writeFileSync(file, "abc");
    nextReply = { status: 200, body: '{"error":0,"token":"flat-token"}' };
    const out = await oa.uploadAndSendFile("u1", file, "promotion");
    assert.deepEqual(out, {
        upload: { error: 0, token: "flat-token" },
        fileToken: "flat-token",
        result: { error: 0, data: { ok: true } },
    });
    assert.equal(lastRequest().url, `${V3}/message/promotion`);
});

test("guard errors keep their wording and order", async () => {
    const before = seen.length;
    await assert.rejects(() => oa.sendText("u1", "hi", "spam"), {
        message: 'Invalid message type "spam". Must be: cs, transaction, promotion',
    });
    await assert.rejects(() => oa.sendText("u1", "hi", "spam", "nobody"), {
        message: "OA not configured. Run: naota-zalo oa login --app-id <id> --secret <key>",
    });
    await assert.rejects(() => oa.getTags("nobody"), /OA not configured/);
    await assert.rejects(() => oa.sendImage("u1", {}), { message: "Provide --image-url or --image-id" });
    await assert.rejects(() => oa.sendImage("u1", {}, "cs", "nobody"), /OA not configured/);
    await assert.rejects(() => oa.sendFile("u1", null, "cs", "nobody"), {
        message: "Missing file token. Upload the file first, or use: oa msg file <user-id> --file <path>",
    });
    await assert.rejects(() => oa.uploadFile(join(sandbox, "nope.bin"), "nobody"), /OA not configured/);
    await assert.rejects(() => oa.sendList("u1", [], "../x"), /Invalid message type/);
    assert.equal(seen.length, before);
});

test("response errors keep their wording", async () => {
    const long = "y".repeat(300);
    nextReply = { status: 500, body: long };
    await assert.rejects(() => oa.getTags(), {
        message: `OA API returned non-JSON response (HTTP 500): ${"y".repeat(200)}`,
    });
    nextReply = { status: 200, body: '{"error":-5}' };
    await assert.rejects(() => oa.getTags(), { message: 'OA API error -5: {"error":-5}' });
    nextReply = { status: 200, body: '{"error":7,"message":"bad"}' };
    await assert.rejects(() => oa.getTags(), { message: "OA API error 7: bad" });
    nextReply = { status: 200, body: '{"error":null,"x":1}' };
    assert.deepEqual(await oa.getTags(), { error: null, x: 1 });
    nextReply = { status: 200, body: "[1,2]" };
    assert.deepEqual(await oa.getTags(), [1, 2]);
});
