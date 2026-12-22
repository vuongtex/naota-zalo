import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HistoryStore, parseTimeBoundary } from "./history-store.js";

/** A message in thread T1 with the given id and time. */
const at = (msgId, timestamp, extra = {}) => ({ msgId, timestamp, text: "hi", threadId: "T1", ...extra });

/** Ids of a result page, in the order returned. */
const ids = (page) => page.messages.map((x) => x.msgId);

const EMPTY_PAGE = { messages: [], cursor: null, hasMore: false };

describe("HistoryStore: adding messages", () => {
    it("counts what it stores, per thread and overall", () => {
        const store = new HistoryStore();
        assert.equal(store.ingest("T1", [at("1", 100), at("2", 200)]), 2);
        assert.equal(store.count("T1"), 2);
        assert.equal(store.size(), 2);
    });

    it("skips ids it already holds, both across calls and inside one batch", () => {
        const store = new HistoryStore();
        store.ingest("T1", [at("1", 100), at("2", 200)]);
        assert.equal(store.ingest("T1", [at("2", 200), at("3", 300)]), 1);
        assert.equal(store.count("T1"), 3);
        assert.equal(new HistoryStore().ingest("T1", [at("7", 1), at("7", 1)]), 1);
    });

    it("compares ids as strings, so 1 and '1' are the same message", () => {
        const store = new HistoryStore();
        store.ingest("T1", [at(1, 100)]);
        assert.equal(store.ingest("T1", [at("1", 100)]), 0);
    });

    it("orders by timestamp whatever order the batch came in", () => {
        const store = new HistoryStore();
        store.ingest("T1", [at("3", 300), at("1", 100), at("2", 200)]);
        assert.deepEqual(ids(store.read("T1", { limit: 10 })), ["1", "2", "3"]);
    });

    it("returns 0 for nothing to add: empty list, non-list, no thread, no msgId", () => {
        const store = new HistoryStore();
        assert.equal(store.ingest("T1", []), 0);
        assert.equal(store.ingest("T1", null), 0);
        assert.equal(store.ingest("", [at("1", 100)]), 0);
        assert.equal(store.ingest("T1", [{ timestamp: 1 }]), 0);
    });

    it("drops the oldest once a thread is over its cap", () => {
        const store = new HistoryStore(3);
        store.ingest("T1", [at("1", 100), at("2", 200), at("3", 300), at("4", 400)]);
        assert.equal(store.count("T1"), 3);
        assert.deepEqual(ids(store.read("T1", { limit: 10 })), ["2", "3", "4"]);
    });
});

describe("HistoryStore: reading pages", () => {
    const fourInT1 = () => {
        const store = new HistoryStore();
        store.ingest("T1", [at("1", 100), at("2", 200), at("3", 300), at("4", 400)]);
        return store;
    };

    it("gives the newest `limit` messages, oldest of them first, with a cursor", () => {
        const page = fourInT1().read("T1", { limit: 2 });
        assert.deepEqual(ids(page), ["3", "4"]);
        assert.equal(page.cursor, "3");
        assert.equal(page.hasMore, true);
    });

    it("walks back in time with the cursor until nothing is left", () => {
        const store = fourInT1();
        const older = store.read("T1", { limit: 2, before: store.read("T1", { limit: 2 }).cursor });
        assert.deepEqual(ids(older), ["1", "2"]);
        assert.equal(older.hasMore, false);
    });

    it("an unknown thread is an empty page", () => {
        assert.deepEqual(new HistoryStore().read("nope", { limit: 5 }), EMPTY_PAGE);
    });

    it("a cursor it no longer holds means nothing older exists", () => {
        assert.deepEqual(fourInT1().read("T1", { limit: 10, before: "9999" }), EMPTY_PAGE);
    });
});

describe("HistoryStore: query filters", () => {
    // T1: alice@100, bob@200, alice@300   T2: alice@150, carol@250
    const twoThreads = () => {
        const store = new HistoryStore();
        store.ingest("T1", [
            at("1", 100, { senderId: "alice" }),
            at("2", 200, { senderId: "bob" }),
            at("3", 300, { senderId: "alice" }),
        ]);
        store.ingest("T2", [
            at("4", 150, { senderId: "alice", threadId: "T2" }),
            at("5", 250, { senderId: "carol", threadId: "T2" }),
        ]);
        return store;
    };

    it("one sender in one thread", () => {
        assert.deepEqual(ids(twoThreads().query({ threadId: "T1", senderId: "alice" })), ["1", "3"]);
    });

    it("one sender over every thread, merged by time", () => {
        assert.deepEqual(ids(twoThreads().query({ senderId: "alice" })), ["1", "4", "3"]);
    });

    it("since and until are both inclusive", () => {
        assert.deepEqual(ids(twoThreads().query({ since: 150, until: 250 })).sort(), ["2", "4", "5"]);
    });

    it("sender and time window together, across threads", () => {
        assert.deepEqual(ids(twoThreads().query({ senderId: "alice", since: 120 })), ["4", "3"]);
    });

    it("cursor paging also works on a merged result", () => {
        const store = twoThreads();
        const newest = store.query({ senderId: "alice", limit: 1 });
        assert.deepEqual(ids(newest), ["3"]);
        assert.equal(newest.hasMore, true);
        assert.deepEqual(ids(store.query({ senderId: "alice", limit: 10, before: newest.cursor })), ["1", "4"]);
    });

    it("a missing cursor on a merged result is an empty page", () => {
        assert.deepEqual(twoThreads().query({ senderId: "alice", before: "9999" }), EMPTY_PAGE);
    });

    it("same timestamp: ordered by msgId as text", () => {
        const store = new HistoryStore();
        store.ingest("T1", [at("b", 100), at("a", 100), at("c", 100)]);
        assert.deepEqual(ids(store.query({ threadId: "T1" })), ["a", "b", "c"]);
    });
});

describe("parseTimeBoundary", () => {
    it("numbers and digit strings are milliseconds as given", () => {
        assert.equal(parseTimeBoundary(1785070103366), 1785070103366);
        assert.equal(parseTimeBoundary("1785070103366"), 1785070103366);
    });

    it("a bare date is local midnight, or the day's last millisecond for an end bound", () => {
        const midnight = new Date("2026-07-26T00:00:00").getTime();
        assert.equal(parseTimeBoundary("2026-07-26"), midnight);
        assert.equal(parseTimeBoundary("2026-07-26", true), midnight + 86400000 - 1);
    });

    it("an ISO time with Z is read as UTC", () => {
        assert.equal(parseTimeBoundary("2026-07-26T10:00:00Z"), Date.parse("2026-07-26T10:00:00Z"));
    });

    it("empty or unparseable input gives null", () => {
        for (const v of [null, undefined, "", "not-a-date", Number.NaN]) assert.equal(parseTimeBoundary(v), null);
    });
});

describe("HistoryStore: kept on disk (1.5.0)", () => {
    const newFile = () => join(mkdtempSync(join(tmpdir(), "history-")), "history.jsonl");

    it("a second store on the same file sees the first one's messages", () => {
        const file = newFile();
        const now = Date.now();
        const first = new HistoryStore(2000, { filePath: file });
        first.ingest("T1", [at("1", now - 1000), at("2", now - 500)]);
        first.ingest("T2", [at("9", now - 100, { threadId: "T2" })]);
        const second = new HistoryStore(2000, { filePath: file });
        assert.equal(second.count("T1"), 2);
        assert.equal(second.count("T2"), 1);
        assert.deepEqual(ids(second.read("T1")), ["1", "2"]);
    });

    it("a repeated message is written once; a half-written last line is ignored", () => {
        const file = newFile();
        const now = Date.now();
        const store = new HistoryStore(2000, { filePath: file });
        store.ingest("T1", [at("1", now)]);
        store.ingest("T1", [at("1", now)]);
        assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
        appendFileSync(file, '{"msgId":"2","threadId":"T1","tim');
        assert.equal(new HistoryStore(2000, { filePath: file }).count("T1"), 1);
    });

    it("expired messages are left out when loading and removed by compaction", () => {
        const file = newFile();
        const DAY = 86400000;
        let clock = Date.now();
        const opts = { filePath: file, keepDays: 30, now: () => clock };
        new HistoryStore(2000, opts).ingest("T1", [at("old", clock - 40 * DAY), at("new", clock - DAY)]);
        const reloaded = new HistoryStore(2000, opts);
        assert.deepEqual(ids(reloaded.read("T1")), ["new"]);
        reloaded.compact();
        assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
        clock += 31 * DAY;
        reloaded.compact();
        assert.equal(reloaded.count("T1"), 0);
        assert.equal(readFileSync(file, "utf8"), "");
    });

    it("with no file path it simply works in memory", () => {
        const store = new HistoryStore(2000);
        store.ingest("T1", [at("1", 100)]);
        assert.equal(store.count("T1"), 1);
    });
});

describe("a very long history file", () => {
    it("loads 200,000 messages of one conversation", () => {
        const file = join(mkdtempSync(join(tmpdir(), "hs-long-")), "history.jsonl");
        const now = 1_800_000_000_000;
        let text = "";
        for (let i = 0; i < 200_000; i++) text += `{"threadId":"g","msgId":"${i}","timestamp":${now - i}}\n`;
        writeFileSync(file, text);
        const store = new HistoryStore(2000, { filePath: file, now: () => now });
        assert.equal(store.count("g"), 2000);
        assert.equal(store.read("g", { limit: 1 }).messages[0].msgId, "0");
    });
});
