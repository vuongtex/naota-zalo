/** `group history --json` when Zalo gives nothing: NAOTA's image reader must still find the pictures seen here. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";

const HOME = fs.mkdtempSync(join(tmpdir(), "nz-ghist-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const DATA = join(HOME, ".zalo-agent-cli");
const { __setSessionForTests, clearSession } = await import("../core/zalo-client.js");
const { registerGroupCommands } = await import("./group.js");
const { HistoryStore } = await import("../mcp/history-store.js");
const { toHistoryMessage } = await import("../mcp/message-normalize.js");
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

test("pictures come back from the saved history with their link, caption and sender", async () => {
    const store = new HistoryStore(100, { filePath: join(DATA, "history.jsonl") });
    const at = Date.now() - 5000;
    const event = (msgId, msgType, content) => ({
        type: 1,
        threadId: "7",
        data: { msgId, cliMsgId: `c${msgId}`, uidFrom: "5", msgType, content, ts: String(at) },
    });
    store.ingest("7", [
        toHistoryMessage(event("1", "chat.photo", { href: "https://cdn/1.jpg", title: "Bảng giá" })),
        toHistoryMessage(event("2", "webchat", "https://shop.vn")),
        // Saved by an older version: the link is only in the text.
        { ...toHistoryMessage(event("3", "chat.photo", { href: "https://cdn/3.jpg" })), attachment: undefined },
    ]);
    const api = {
        getCloudMessage: async () => {
            throw new Error("Request failed with status code 404");
        },
    };
    const lines = [];
    const { log } = console;
    console.log = (...a) => lines.push(a.join(" "));
    __setSessionForTests(api, "999");
    try {
        const program = new Command().option("--json").exitOverride();
        registerGroupCommands(program);
        await program.parseAsync(["node", "x", "--json", "group", "history", "7", "-n", "10"]);
    } finally {
        console.log = log;
        clearSession();
    }
    const got = JSON.parse(lines.join("\n"));
    assert.deepEqual([got.count, got.complete, got.source], [3, false, "local"]);
    assert.match(got.note, /404/);
    const [captioned, text, older] = got.messages;
    assert.deepEqual(captioned.content, { href: "https://cdn/1.jpg", title: "Bảng giá" });
    assert.deepEqual([captioned.msgType, captioned.fromUid, captioned.timestamp], ["chat.photo", "5", at]);
    assert.deepEqual([text.msgType, text.content], ["webchat", "https://shop.vn"]);
    assert.equal(older.content.href, "https://cdn/3.jpg");
});
