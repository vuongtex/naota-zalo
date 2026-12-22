/**
 * Reading a group after Zalo closed the old history address: the cloud message service, joined with what is saved
 * here. The first test runs the real zca-js method against a stand-in for the HTTP call; the rest use a fake.
 */
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOME = mkdtempSync(join(tmpdir(), "nz-group-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const filePath = join(HOME, "history.jsonl");
const { readGroupMessages } = await import("./group-messages.js");
const { findLastMessage } = await import("./last-message.js");
after(() => rmSync(HOME, { recursive: true, force: true }));
beforeEach(() => rmSync(filePath, { force: true }));

const raw = (n, over = {}) => ({
    threadId: "7",
    data: {
        msgId: `m${n}`,
        cliMsgId: `c${n}`,
        uidFrom: "5",
        idTo: "7",
        ts: String(n * 1000),
        content: `t${n}`,
        ...over,
    },
});
const page = (numbers, over = {}) => ({ groupMsgs: numbers.map((n) => raw(n)), hasMore: 0, isFiltered: 0, ...over });
const save = (...rows) =>
    writeFileSync(
        filePath,
        rows
            .map(([n, over]) =>
                JSON.stringify({
                    ...{ msgId: `m${n}`, cliMsgId: `c${n}`, threadId: "7", threadType: "group", senderId: "5" },
                    ...{ text: `saved ${n}`, type: "text", timestamp: n * 1000 },
                    ...over,
                }),
            )
            .join("\n") + "\n",
    );
/** Fake API answering page after page; a function is called, "hang" never answers. */
function cloud(...answers) {
    const asked = [];
    const getCloudMessage = async (...args) => {
        asked.push(args);
        const next = answers.shift();
        if (next === "hang") return new Promise(() => {});
        return typeof next === "function" ? next() : next;
    };
    return { asked, getCloudMessage };
}
const boom = (message, code) => () => {
    throw Object.assign(new Error(message), { code });
};
const read = (api, count, opts = {}) => readGroupMessages(api, "7", count, { filePath, budgetMs: 200, ...opts });
const ids = (result) => result.items.map((m) => m.raw?.data.msgId ?? `saved ${m.saved.msgId}`);

describe("readGroupMessages", () => {
    it("asks the service Zalo Web uses now, not the address that was closed", async () => {
        const key = Buffer.alloc(16, 3);
        const paths = [];
        const encrypt = (value) => {
            const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16));
            return c.update(JSON.stringify(value), "utf8", "base64") + c.final("base64");
        };
        const file = join(dirname(fileURLToPath(import.meta.resolve("zca-js"))), "apis", "getCloudMessage.js");
        const { getCloudMessageFactory } = await import(pathToFileURL(file).href);
        const ctx = {
            secretKey: key.toString("base64"),
            uid: "999",
            imei: "I",
            userAgent: "UA",
            API_TYPE: 30,
            API_VERSION: 695,
            cookie: { getCookieString: async () => "" },
            options: {
                logging: false,
                polyfill: async (url) => {
                    const u = new URL(url);
                    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16));
                    const sent = JSON.parse(d.update(u.searchParams.get("params"), "base64", "utf8") + d.final("utf8"));
                    paths.push([u.host, u.pathname, sent.groupId]);
                    const data = { groupMsgs: [raw(1).data], hasMore: 0 };
                    const body = { error_code: 0, data: encrypt({ error_code: 0, data }) };
                    return { ok: true, headers: new Headers(), json: async () => body };
                },
            },
        };
        const map = { group_cloud_message: ["https://cm.test"] };
        const api = { getCloudMessage: getCloudMessageFactory(ctx, { zpwServiceMap: map }) };
        const got = await read(api, 1);
        assert.deepEqual(paths, [["cm.test", "/api/cm/getrecentv2", "7"]]);
        assert.deepEqual(ids(got), ["m1"]);
        assert.equal(got.complete, true);
    });

    it("pages back with the cursor of the page before and returns the newest, oldest first", async () => {
        const api = cloud(
            page([9, 8], { hasMore: 1, lastMsgId: "m8", isOld: 1 }),
            page([7, 6], { hasMore: 1, lastMsgId: "m6" }),
        );
        const got = await read(api, 3);
        assert.deepEqual(api.asked, [
            ["7", undefined, { isOld: undefined }],
            ["7", "m8", { isOld: 1 }],
        ]);
        assert.deepEqual(ids(got), ["m7", "m8", "m9"]);
        assert.deepEqual([got.complete, got.hasMore, got.source, got.note], [true, true, "zalo", null]);
    });

    it("a filtered page is filled from the saved history and never called complete", async () => {
        save([1], [2], [3, { threadType: "dm" }], [4, { threadId: "8" }], [9]);
        const got = await read(cloud(page([9], { hasMore: 1, isFiltered: 1, lastMsgId: "" })), 5);
        assert.deepEqual(ids(got), ["saved m1", "saved m2", "m9"]);
        assert.deepEqual([got.complete, got.source], [false, "both"]);
        assert.match(got.note, /after this account signed in/);
    });

    it("fewer messages than asked for are not called complete even when Zalo says that is all", async () => {
        const got = await read(cloud(page([9])), 5);
        assert.deepEqual([ids(got), got.complete], [["m9"], false]);
    });

    it("a refusal or no answer falls back to the saved history, quickly", async () => {
        save([1], [2]);
        const refused = await read(cloud(boom("Request failed with status code 404")), 5);
        assert.deepEqual([ids(refused), refused.source, refused.complete], [["saved m1", "saved m2"], "local", false]);
        assert.match(refused.note, /status code 404/);
        const started = Date.now();
        const silent = await read(cloud("hang"), 5);
        assert.ok(Date.now() - started < 2000);
        assert.deepEqual([silent.source, silent.complete], ["local", false]);
        assert.match(silent.note, /did not answer/);
    });

    it("a page that fails midway keeps what already came", async () => {
        const got = await read(cloud(page([9], { hasMore: 1, lastMsgId: "m9" }), boom("reset")), 5);
        assert.deepEqual([ids(got), got.complete], [["m9"], false]);
    });

    it("with nothing from Zalo and nothing saved it is an error, not an empty answer", async () => {
        await assert.rejects(read(cloud(boom("no")), 5), /Zalo refused \(no\).*no message of this group is saved/);
        await assert.rejects(read(cloud(page([])), 5), /shows none to this sign-in/);
        await assert.rejects(read(cloud(boom("Stop retry", -69)), 5), /shows none to this sign-in/);
        await assert.rejects(read(cloud(page([])), Number.NaN), /whole number/);
    });

    it("a service that repeats its cursor does not loop", async () => {
        const same = page([9], { hasMore: 1, lastMsgId: "m9" });
        const api = cloud(same, same, same, same);
        await read(api, 5);
        assert.equal(api.asked.length, 2);
    });
});

describe("findLastMessage for a group", () => {
    it("does not wait for a service that never answers", async () => {
        save([4]);
        const started = Date.now();
        const last = await findLastMessage(cloud("hang"), "7", 1, { filePath, waitMs: 50 });
        assert.ok(Date.now() - started < 2000);
        assert.equal(last.globalMsgId, "m4");
    });
});
