// Pins the exact bytes HistoryStore puts on disk, so a customer's history file written by an
// older build still loads, and a newer build writes the very same lines.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HistoryStore, DEFAULT_KEEP_DAYS } from "./history-store.js";

const DAY = 86400000;
const freshPath = (sub = "") => join(mkdtempSync(join(tmpdir(), "hs-fmt-")), sub, "history.jsonl");

describe("history file format", () => {
    it("keeps 30 days by default", () => {
        assert.equal(DEFAULT_KEEP_DAYS, 30);
    });

    it("appends one JSON.stringify line per new message, newline-terminated, keys in caller order", () => {
        const file = freshPath("nested/dir");
        const t = 1_800_000_000_000;
        const store = new HistoryStore(2000, { filePath: file, now: () => t });
        const a = { threadId: "T1", msgId: "10", timestamp: t - 5, text: "xin chào", extra: { k: [1, 2] } };
        const b = { msgId: 11, timestamp: t - 9, threadId: "T1" };
        store.ingest("T1", [a, b, { timestamp: 3 }]);
        assert.equal(readFileSync(file, "utf8"), JSON.stringify(a) + "\n" + JSON.stringify(b) + "\n");
        store.ingest("T2", [{ msgId: "x", threadId: "T2", timestamp: t }]);
        assert.equal(
            readFileSync(file, "utf8"),
            JSON.stringify(a) +
                "\n" +
                JSON.stringify(b) +
                "\n" +
                '{"msgId":"x","threadId":"T2","timestamp":' +
                t +
                "}\n",
        );
    });

    it("loads lines written by an older build, skipping blanks, junk, missing ids and expired entries", () => {
        const file = freshPath();
        const t = 1_800_000_000_000;
        const lines = [
            JSON.stringify({ msgId: "1", threadId: "A", timestamp: t - 2 * DAY, text: "a" }),
            "",
            "   ",
            "not json",
            JSON.stringify({ msgId: null, threadId: "A", timestamp: t }),
            JSON.stringify({ msgId: "2", timestamp: t }),
            JSON.stringify({ msgId: 0, threadId: "B", timestamp: t - DAY }),
            JSON.stringify({ msgId: "old", threadId: "A", timestamp: t - 31 * DAY }),
            JSON.stringify({ msgId: "nots", threadId: "A" }),
            JSON.stringify({ msgId: "1", threadId: "A", timestamp: t - 2 * DAY, text: "dup" }),
        ];
        writeFileSync(file, lines.join("\n") + "\n");
        const store = new HistoryStore(2000, { filePath: file, now: () => t });
        assert.deepEqual(store.threadIds(), ["A", "B"]);
        assert.deepEqual(
            store.read("A").messages.map((m) => [m.msgId, m.text]),
            [["1", "a"]],
        );
        assert.equal(store.count("B"), 1);
        // Loading never writes.
        assert.equal(readFileSync(file, "utf8"), lines.join("\n") + "\n");
    });

    it("compact writes kept messages thread by thread, oldest first, via a .tmp rename", () => {
        const file = freshPath();
        const t = 1_800_000_000_000;
        const store = new HistoryStore(2, { filePath: file, now: () => t });
        store.ingest("T2", [{ msgId: "z", threadId: "T2", timestamp: t - 1 }]);
        store.ingest("T1", [
            { msgId: "c", threadId: "T1", timestamp: t - 3 },
            { msgId: "a", threadId: "T1", timestamp: t - 10 },
            { msgId: "b", threadId: "T1", timestamp: t - 5 },
        ]);
        store.compact();
        assert.equal(existsSync(`${file}.tmp`), false);
        assert.equal(
            readFileSync(file, "utf8"),
            [
                { msgId: "z", threadId: "T2", timestamp: t - 1 },
                { msgId: "b", threadId: "T1", timestamp: t - 5 },
                { msgId: "c", threadId: "T1", timestamp: t - 3 },
            ]
                .map((m) => JSON.stringify(m))
                .join("\n") + "\n",
        );
    });

    it("keepDays below one is treated as one day", () => {
        const file = freshPath();
        const t = 1_800_000_000_000;
        const store = new HistoryStore(2000, { filePath: file, keepDays: 0, now: () => t });
        store.ingest("T1", [
            { msgId: "1", threadId: "T1", timestamp: t - DAY + 1 },
            { msgId: "2", threadId: "T1", timestamp: t - DAY - 1 },
        ]);
        store.compact();
        assert.deepEqual(
            store.read("T1").messages.map((m) => m.msgId),
            ["1"],
        );
    });

    it("auto-compacts once the file passes 10000 lines", () => {
        const file = freshPath();
        const t = 1_800_000_000_000;
        const store = new HistoryStore(1, { filePath: file, now: () => t });
        for (let i = 0; i < 10001; i++) store.ingest("T1", [{ msgId: String(i), threadId: "T1", timestamp: t + i }]);
        assert.equal(
            readFileSync(file, "utf8"),
            JSON.stringify({ msgId: "10000", threadId: "T1", timestamp: t + 10000 }) + "\n",
        );
    });

    it("an ingest with only invalid messages still registers the thread id", () => {
        const store = new HistoryStore();
        store.ingest("T1", [{ timestamp: 1 }]);
        assert.deepEqual(store.threadIds(), ["T1"]);
        assert.equal(store.count("T1"), 0);
    });

    it("query returns copies and find returns the stored object", () => {
        const store = new HistoryStore();
        const orig = { msgId: 5, timestamp: 1, threadId: "T1" };
        store.ingest("T1", [orig]);
        const page = store.query({ threadId: "T1" });
        page.messages[0].text = "changed";
        assert.equal(store.find("T1", 5).text, undefined);
        assert.equal(store.find("T1", "5"), orig);
        assert.equal(store.find("T1", null), null);
        assert.equal(store.find("nope", 5), null);
    });
});
