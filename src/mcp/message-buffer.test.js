import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MessageBuffer } from "./message-buffer.js";

const HOUR = 60 * 60 * 1000;

/** A fresh message stamped "now" unless an explicit time is passed. */
const note = (text, at = Date.now()) => ({ text, timestamp: at });

/** Fill one conversation with `count` messages named `${prefix}1`, `${prefix}2`, ... */
function fill(buffer, threadId, count, prefix = "n") {
    for (let k = 1; k <= count; k += 1) buffer.push(threadId, note(`${prefix}${k}`));
}

const texts = (result) => result.messages.map((m) => m.text);

describe("MessageBuffer: limits chosen at construction", () => {
    it("caps a conversation at 500 messages when no size is given", () => {
        const store = new MessageBuffer();
        fill(store, "c", 501);
        const all = store.read("c", 0, 1000);
        assert.equal(all.messages.length, 500);
        assert.equal(all.messages[0].text, "n2");
    });

    it("keeps a message just under two hours old and drops one just over, by default", () => {
        const store = new MessageBuffer();
        const now = Date.now();
        store.push("c", note("recent", now - 2 * HOUR + 60_000));
        store.push("c", note("stale", now - 2 * HOUR - 1000));
        assert.deepEqual(texts(store.read("c")), ["recent"]);
    });

    it("honours a custom size and age", () => {
        const store = new MessageBuffer(2, 10_000);
        store.push("c", note("too old", Date.now() - 20_000));
        assert.deepEqual(store.read("c").messages, []);
        fill(store, "c", 3);
        assert.deepEqual(texts(store.read("c")), ["n2", "n3"]);
    });

    it("begins empty, with cursor 0 and no stats", () => {
        const store = new MessageBuffer();
        assert.equal(store.cursor(), 0);
        assert.deepEqual(store.getStats(), []);
        assert.deepEqual(store.read(), { messages: [], cursor: 0, hasMore: false });
    });
});

describe("MessageBuffer: storing and reading", () => {
    it("returns a stored message together with its cursor", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("xin chao"));
        const out = store.read("alpha");
        assert.deepEqual(texts(out), ["xin chao"]);
        assert.equal(out.cursor, 1);
        assert.equal(out.hasMore, false);
    });

    it("returns every message of a conversation in arrival order", () => {
        const store = new MessageBuffer();
        fill(store, "alpha", 3);
        assert.deepEqual(texts(store.read("alpha")), ["n1", "n2", "n3"]);
    });

    it("writes increasing _cursor numbers onto the stored objects", () => {
        const store = new MessageBuffer();
        const first = note("one");
        const second = note("two");
        store.push("alpha", first);
        store.push("alpha", second);
        assert.equal(first._cursor, 1);
        assert.equal(second._cursor, 2);
    });

    it("reads across all conversations, ordered by cursor, when no thread is named", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("a1"));
        store.push("beta", note("b1"));
        store.push("alpha", note("a2"));
        assert.deepEqual(texts(store.read()), ["a1", "b1", "a2"]);
    });

    it("gives an empty page and the original cursor for an unknown conversation", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("x"));
        assert.deepEqual(store.read("ghost"), { messages: [], cursor: 0, hasMore: false });
        assert.equal(store.read("ghost", 7).cursor, 7);
    });
});

describe("MessageBuffer: incremental reads", () => {
    it("only returns what arrived after the cursor handed back earlier", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("before"));
        const seen = store.read("alpha").cursor;
        store.push("alpha", note("after"));
        assert.deepEqual(texts(store.read("alpha", seen)), ["after"]);
    });

    it("returns nothing new when reading from the latest cursor", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("only"));
        const latest = store.read("alpha").cursor;
        const again = store.read("alpha", latest);
        assert.deepEqual(again.messages, []);
        assert.equal(again.cursor, latest);
    });

    it("pages by maxCount and reports hasMore", () => {
        const store = new MessageBuffer();
        fill(store, "alpha", 5);
        const firstPage = store.read("alpha", 0, 3);
        assert.deepEqual(texts(firstPage), ["n1", "n2", "n3"]);
        assert.equal(firstPage.hasMore, true);
        assert.equal(firstPage.cursor, 3);
        const rest = store.read("alpha", firstPage.cursor, 3);
        assert.deepEqual(texts(rest), ["n4", "n5"]);
        assert.equal(rest.hasMore, false);
    });

    it("says hasMore is false when the page holds everything", () => {
        const store = new MessageBuffer();
        fill(store, "alpha", 2);
        assert.equal(store.read("alpha", 0, 20).hasMore, false);
    });

    it("defaults to a page of 20", () => {
        const store = new MessageBuffer();
        fill(store, "alpha", 25);
        const out = store.read("alpha");
        assert.equal(out.messages.length, 20);
        assert.equal(out.hasMore, true);
    });
});

describe("MessageBuffer: markRead", () => {
    it("drops messages up to and including the cursor and counts them", () => {
        const store = new MessageBuffer();
        fill(store, "alpha", 2);
        assert.equal(store.markRead(store.read("alpha").cursor), 2);
        assert.deepEqual(store.read("alpha").messages, []);
    });

    it("leaves later messages in place", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("old"));
        const mark = store.read("alpha").cursor;
        store.push("alpha", note("new"));
        store.markRead(mark);
        assert.deepEqual(texts(store.read("alpha")), ["new"]);
    });

    it("returns 0 when repeated with the same cursor", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("x"));
        const mark = store.read("alpha").cursor;
        store.markRead(mark);
        assert.equal(store.markRead(mark), 0);
    });

    it("clears every conversation it covers", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("a"));
        store.push("beta", note("b"));
        assert.equal(store.markRead(store.read().cursor), 2);
    });

    it("does not reset the cursor counter", () => {
        const store = new MessageBuffer();
        fill(store, "alpha", 2);
        store.markRead(2);
        store.push("alpha", note("later"));
        assert.equal(store.read("alpha").messages[0]._cursor, 3);
    });
});

describe("MessageBuffer: trimming by size", () => {
    it("keeps only the newest maxSize messages of a conversation", () => {
        const store = new MessageBuffer(3, 10 * HOUR);
        fill(store, "alpha", 5, "m");
        assert.deepEqual(texts(store.read("alpha")), ["m3", "m4", "m5"]);
    });

    it("applies the cap per conversation, not overall", () => {
        const store = new MessageBuffer(2, 10 * HOUR);
        fill(store, "alpha", 2, "a");
        fill(store, "beta", 2, "b");
        assert.equal(store.read().messages.length, 4);
    });
});

describe("MessageBuffer: trimming by age", () => {
    it("drops expired messages the next time the conversation receives one", async () => {
        const store = new MessageBuffer(500, 40);
        store.push("alpha", note("old"));
        await new Promise((done) => setTimeout(done, 70));
        store.push("alpha", note("new"));
        assert.deepEqual(texts(store.read("alpha")), ["new"]);
    });

    it("only trims the conversation that just received a message", async () => {
        const store = new MessageBuffer(500, 30);
        store.push("alpha", note("stale"));
        await new Promise((done) => setTimeout(done, 60));
        store.push("beta", note("fresh"));
        assert.deepEqual(texts(store.read("alpha")), ["stale"]);
        store.push("alpha", note("wake"));
        assert.deepEqual(texts(store.read("alpha")), ["wake"]);
    });

    it("forgets a conversation entirely once nothing in it is young enough", () => {
        const store = new MessageBuffer(500, 1000);
        store.push("alpha", note("ancient", Date.now() - 5000));
        assert.deepEqual(store.getStats(), []);
        assert.equal(store.getThreadType("alpha"), null);
        assert.equal(store.cursor(), 1);
    });

    it("treats a message without a timestamp as expired", () => {
        const store = new MessageBuffer();
        store.push("alpha", { text: "no time" });
        assert.deepEqual(store.read("alpha").messages, []);
    });
});

describe("MessageBuffer: separate conversations", () => {
    it("keeps each conversation's messages apart", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("from alpha"));
        store.push("beta", note("from beta"));
        assert.deepEqual(texts(store.read("alpha")), ["from alpha"]);
        assert.deepEqual(texts(store.read("beta")), ["from beta"]);
    });

    it("a shared markRead keeps, in each conversation, only what came after the cursor", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("early"));
        const mark = store.read().cursor;
        store.push("beta", note("late"));
        store.markRead(mark);
        assert.equal(store.read("alpha").messages.length, 0);
        assert.deepEqual(texts(store.read("beta")), ["late"]);
    });

    it("numbers messages with one counter across conversations", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("x"));
        store.push("beta", note("y"));
        assert.equal(store.cursor(), 2);
        assert.equal(store.read("beta").cursor, 2);
    });
});

describe("MessageBuffer: getStats", () => {
    it("lists unread, total and lastActivity for each conversation", () => {
        const store = new MessageBuffer();
        const started = Date.now();
        fill(store, "alpha", 2);
        store.push("beta", note("c"));
        const rows = store.getStats(0);
        assert.deepEqual(
            rows.map((r) => [r.threadId, r.unread, r.total]),
            [
                ["alpha", 2, 2],
                ["beta", 1, 1],
            ],
        );
        for (const row of rows) {
            assert.equal(typeof row.lastActivity, "number");
            assert.ok(row.lastActivity >= started);
        }
        assert.deepEqual(Object.keys(rows[0]).sort(), ["lastActivity", "threadId", "total", "unread"]);
    });

    it("counts as unread only messages past the given cursor", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("seen"));
        const mark = store.read("alpha").cursor;
        store.push("alpha", note("unseen"));
        const [row] = store.getStats(mark);
        assert.equal(row.unread, 1);
        assert.equal(row.total, 2);
    });

    it("uses cursor 0 when called without one", () => {
        const store = new MessageBuffer();
        fill(store, "alpha", 3);
        assert.equal(store.getStats()[0].unread, 3);
    });

    it("leaves out conversations emptied by markRead", () => {
        const store = new MessageBuffer(500, 10 * HOUR);
        store.push("alpha", note("x"));
        store.markRead(store.read("alpha").cursor);
        assert.deepEqual(store.getStats(0), []);
    });
});

describe("MessageBuffer: getThreadType", () => {
    it("takes the type from the oldest stored message", () => {
        const store = new MessageBuffer();
        store.push("alpha", { text: "hi", threadType: "dm", timestamp: Date.now() });
        store.push("alpha", { text: "again", threadType: "group", timestamp: Date.now() });
        assert.equal(store.getThreadType("alpha"), "dm");
    });

    it("reports group conversations", () => {
        const store = new MessageBuffer();
        store.push("g", { text: "hello all", threadType: "group", timestamp: Date.now() });
        assert.equal(store.getThreadType("g"), "group");
    });

    it("is null for a conversation it has never seen", () => {
        assert.equal(new MessageBuffer().getThreadType("nobody"), null);
    });

    it("is null when the oldest message carries no type", () => {
        const store = new MessageBuffer();
        store.push("alpha", note("untyped"));
        assert.equal(store.getThreadType("alpha"), null);
    });

    it("is null once the conversation has been emptied", () => {
        const store = new MessageBuffer();
        store.push("alpha", { text: "x", threadType: "dm", timestamp: Date.now() });
        store.markRead(1);
        assert.equal(store.getThreadType("alpha"), null);
    });
});

describe("MessageBuffer: has and find by message id", () => {
    it("looks ids up within one conversation, accepting numbers or strings", () => {
        const store = new MessageBuffer(500, 2 * HOUR);
        store.push("T1", { id: "42", threadId: "T1", timestamp: Date.now(), text: "x" });
        assert.equal(store.has("T1", "42"), true);
        assert.equal(store.has("T1", 42), true);
        assert.equal(store.has("T2", "42"), false);
        assert.equal(store.has("T1", "43"), false);
        assert.equal(store.has("T1", null), false);
        assert.equal(store.has("T1", undefined), false);
    });

    it("find returns the very object stored, or null", () => {
        const store = new MessageBuffer();
        const original = { id: 7, cliMsgId: "c7", timestamp: Date.now() };
        store.push("T1", original);
        assert.equal(store.find("T1", "7"), original);
        assert.equal(store.find("T1", 8), null);
        assert.equal(store.find("other", 7), null);
        assert.equal(store.find("T1", null), null);
    });

    it("no longer finds a message after markRead discarded it", () => {
        const store = new MessageBuffer();
        store.push("T1", { id: "1", timestamp: Date.now() });
        store.markRead(1);
        assert.equal(store.has("T1", "1"), false);
    });
});

describe("MessageBuffer: push listener", () => {
    it("calls the listener with each new cursor", () => {
        const store = new MessageBuffer();
        const heard = [];
        store.setOnPush((c) => heard.push(c));
        store.push("a", note("first"));
        store.push("b", note("second"));
        assert.deepEqual(heard, [1, 2]);
        assert.equal(store.cursor(), 2);
    });

    it("still calls the listener when the message was trimmed away at once", () => {
        const store = new MessageBuffer(500, 1000);
        const heard = [];
        store.setOnPush((c) => heard.push(c));
        store.push("a", note("expired", Date.now() - 10_000));
        assert.deepEqual(heard, [1]);
    });

    it("stores the message even if the listener throws", () => {
        const store = new MessageBuffer();
        const logged = [];
        const realError = console.error;
        console.error = (...args) => logged.push(args.join(" "));
        try {
            store.setOnPush(() => {
                throw new Error("listener broke");
            });
            assert.doesNotThrow(() => store.push("a", note("kept")));
        } finally {
            console.error = realError;
        }
        assert.equal(store.read("a").messages.length, 1);
        assert.deepEqual(logged, ["[message-buffer] onPush listener threw: listener broke"]);
    });

    it("has no listener at first, and setting null or a non-function removes it", () => {
        const store = new MessageBuffer();
        assert.equal(store.cursor(), 0);
        const heard = [];
        store.setOnPush((c) => heard.push(c));
        store.setOnPush(null);
        store.push("a", note("quiet"));
        store.setOnPush((c) => heard.push(c));
        store.setOnPush("not a function");
        store.push("a", note("still quiet"));
        assert.deepEqual(heard, []);
    });
});
