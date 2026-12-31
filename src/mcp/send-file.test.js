import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { MAX_FILES_PER_SEND, sendFileFromOutbox } from "./send-file.js";

function api({ listening = true } = {}) {
    const a = {
        listener: { ws: listening ? { readyState: 1 } : null },
        calls: [],
        async uploadAttachment(paths) {
            return paths.map((p) => ({ p }));
        },
        async sendMessage(content, threadId, type) {
            const up = await a.uploadAttachment(content.attachments);
            a.calls.push({ content, threadId, type });
            return { attachment: up.map((_, i) => ({ msgId: 7 + i })) };
        },
    };
    return a;
}

describe("sendFileFromOutbox", () => {
    let outbox;
    beforeEach(() => {
        outbox = fs.mkdtempSync(join(os.tmpdir(), "outbox-"));
        fs.writeFileSync(join(outbox, "Danh sach.xlsx"), "x");
    });
    afterEach(() => fs.rmSync(outbox, { recursive: true, force: true }));

    it("sends an outbox file with its caption and returns the message ids", async () => {
        const a = api();
        const res = await sendFileFromOutbox(
            a,
            { threadId: "42", threadType: 1, paths: [join(outbox, "Danh sach.xlsx")], caption: "Gửi chị" },
            { outbox },
        );
        assert.deepEqual(res, { success: true, sent: 1, files: ["Danh sach.xlsx"], messageIds: ["7"] });
        assert.equal(a.calls[0].threadId, "42");
        assert.equal(a.calls[0].type, 1);
        assert.equal(a.calls[0].content.msg, "Gửi chị");
    });

    it("tags people on one or several pictures, and reports when nobody was tagged", async () => {
        const [one, two] = ["a.png", "b.png"].map((name) => join(outbox, name));
        fs.writeFileSync(one, "x");
        fs.writeFileSync(two, "x");
        const base = { threadId: "42", threadType: 1, caption: "@An xem", mentions: ["0:U1:3"] };
        const a = api();
        const tagged = await sendFileFromOutbox(a, { ...base, paths: [one] }, { outbox });
        assert.equal(tagged.tagged, true);
        assert.deepEqual(a.calls[0].content.mentions, [{ pos: 0, uid: "U1", len: 3 }]);

        const both = await sendFileFromOutbox(a, { ...base, paths: [one, two] }, { outbox });
        assert.deepEqual([both.sent, both.tagged], [2, true]);
        assert.deepEqual(a.calls[1].content.mentions, a.calls[0].content.mentions);

        const untagged = await sendFileFromOutbox(a, { ...base, threadType: 0, paths: [one] }, { outbox });
        assert.equal(untagged.tagged, false);
        assert.match(untagged.note, /in groups/);
        assert.equal("mentions" in a.calls[2].content, false);
    });

    it("refuses a path outside the outbox before touching Zalo", async () => {
        const a = api();
        await assert.rejects(
            sendFileFromOutbox(a, { threadId: "42", paths: [import.meta.filename] }, { outbox }),
            /outside/,
        );
        assert.equal(a.calls.length, 0);
    });

    it("refuses too many files and an empty list", async () => {
        const many = Array.from({ length: MAX_FILES_PER_SEND + 1 }, () => join(outbox, "Danh sach.xlsx"));
        await assert.rejects(sendFileFromOutbox(api(), { threadId: "1", paths: many }, { outbox }), /At most/);
        await assert.rejects(sendFileFromOutbox(api(), { threadId: "1", paths: [] }, { outbox }), /No paths/);
    });

    it("says so when the live connection is down", async () => {
        const paths = [join(outbox, "Danh sach.xlsx")];
        await assert.rejects(
            sendFileFromOutbox(api({ listening: false }), { threadId: "1", paths }, { outbox }),
            /live connection/,
        );
    });
});
