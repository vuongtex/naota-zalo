import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ThreadFilter } from "./thread-filter.js";

/** Build a filter from watch rules and trigger words (defaults: every chat, no words). */
const filterOf = (rules = ["dm:*", "group:*"], words = []) =>
    new ThreadFilter({ watchThreads: rules, triggerKeywords: words });

describe("ThreadFilter.shouldWatch: whole-type rules", () => {
    it("'dm:*' covers every direct chat", () => {
        const filter = filterOf(["dm:*"]);
        for (const id of ["user_123", "abc", "0"]) assert.equal(filter.shouldWatch(id, "dm"), true);
    });

    it("'group:*' covers every group", () => {
        const filter = filterOf(["group:*"]);
        for (const id of ["support_456", "anything"]) assert.equal(filter.shouldWatch(id, "group"), true);
    });

    it("a type rule never reaches the other type", () => {
        assert.equal(filterOf(["dm:*"]).shouldWatch("some_group", "group"), false);
        assert.equal(filterOf(["group:*"]).shouldWatch("some_user", "dm"), false);
    });

    it("watches both types when the config has no watchThreads", () => {
        const filter = new ThreadFilter({});
        assert.equal(filter.shouldWatch("u", "dm"), true);
        assert.equal(filter.shouldWatch("g", "group"), true);
        assert.equal(filter.shouldWatch("x", "other"), false);
    });
});

describe("ThreadFilter.shouldWatch: single-conversation rules", () => {
    it("'group:<id>' covers that group only", () => {
        const filter = filterOf(["group:support_123"]);
        assert.equal(filter.shouldWatch("support_123", "group"), true);
        assert.equal(filter.shouldWatch("support_456", "group"), false);
    });

    it("'dm:<id>' covers that chat only", () => {
        const filter = filterOf(["dm:user_42"]);
        assert.equal(filter.shouldWatch("user_42", "dm"), true);
        assert.equal(filter.shouldWatch("user_99", "dm"), false);
    });

    it("the id must come with the matching type", () => {
        assert.equal(filterOf(["group:support_123"]).shouldWatch("support_123", "dm"), false);
    });

    it("any one of several rules is enough", () => {
        const filter = filterOf(["dm:a", "group:b"]);
        assert.equal(filter.shouldWatch("a", "dm"), true);
        assert.equal(filter.shouldWatch("b", "group"), true);
        assert.equal(filter.shouldWatch("a", "group"), false);
    });
});

describe("ThreadFilter.shouldWatch: catch-all rules", () => {
    for (const rule of ["*", "*:*"]) {
        it(`'${rule}' covers both direct chats and groups`, () => {
            const filter = filterOf([rule]);
            assert.equal(filter.shouldWatch("user_1", "dm"), true);
            assert.equal(filter.shouldWatch("group_1", "group"), true);
        });
    }
});

describe("ThreadFilter.shouldWatch: nothing matches", () => {
    it("is false when no rule fits", () => {
        const filter = filterOf(["group:specific_only"]);
        assert.equal(filter.shouldWatch("other_group", "group"), false);
        assert.equal(filter.shouldWatch("any_user", "dm"), false);
    });

    it("an explicitly empty rule list watches nothing", () => {
        const filter = filterOf([]);
        assert.equal(filter.shouldWatch("x", "dm"), false);
        assert.equal(filter.shouldWatch("y", "group"), false);
    });

    it("rules are not general globs", () => {
        const filter = filterOf(["dm:user_*", "*:abc"]);
        assert.equal(filter.shouldWatch("user_1", "dm"), false);
        assert.equal(filter.shouldWatch("abc", "dm"), false);
    });
});

describe("ThreadFilter.shouldKeep: notices are dropped", () => {
    for (const type of ["system", "join", "leave", "pin", "unpin", "rename"]) {
        it(`drops type "${type}" even with text`, () => {
            assert.equal(filterOf().shouldKeep({ type, text: "some text" }), false);
        });
    }
});

describe("ThreadFilter.shouldKeep: stickers are dropped", () => {
    it("drops a sticker with or without text", () => {
        assert.equal(filterOf().shouldKeep({ type: "sticker" }), false);
        assert.equal(filterOf().shouldKeep({ type: "sticker", text: "a long caption" }), false);
    });
});

describe("ThreadFilter.shouldKeep: tiny emoji texts are dropped", () => {
    it("drops one emoji", () => {
        assert.equal(filterOf().shouldKeep({ text: "👍" }), false);
    });

    it("drops an emoji written with two code units", () => {
        assert.equal(filterOf().shouldKeep({ text: "😂" }), false);
    });

    it("drops a short whitespace-only text", () => {
        assert.equal(filterOf().shouldKeep({ text: " " }), false);
        assert.equal(filterOf().shouldKeep({ text: "\n " }), false);
    });

    it("keeps short texts that are not all emoji", () => {
        assert.equal(filterOf().shouldKeep({ text: "ok" }), true);
        assert.equal(filterOf().shouldKeep({ text: "a👍" }), true);
    });

    it("keeps texts of 3 or more code units", () => {
        assert.equal(filterOf().shouldKeep({ text: "hey" }), true);
        assert.equal(filterOf().shouldKeep({ text: "👍👍" }), true);
    });
});

describe("ThreadFilter.shouldKeep: everything else stays", () => {
    const kept = [
        { type: "text", text: "Hello there!" },
        { type: "image" },
        { type: "file" },
        { type: "link", text: "https://example.com" },
        { text: "plain message" },
        {},
        { type: "text", text: null },
        { type: "text", text: "" },
    ];
    for (const message of kept) {
        it(`keeps ${JSON.stringify(message)}`, () => {
            assert.equal(filterOf().shouldKeep(message), true);
        });
    }
});

describe("ThreadFilter.isTrigger", () => {
    it("finds a keyword regardless of case on either side", () => {
        assert.equal(filterOf(["dm:*"], ["@bot"]).isTrigger({ text: "Hey @BOT help me" }), true);
        assert.equal(filterOf(["dm:*"], ["URGENT"]).isTrigger({ text: "this is urgent" }), true);
    });

    it("finds a keyword at the start of the text", () => {
        assert.equal(filterOf(["dm:*"], ["help"]).isTrigger({ text: "help me please" }), true);
    });

    it("finds a keyword inside a longer word", () => {
        assert.equal(filterOf(["dm:*"], ["help"]).isTrigger({ text: "unhelpful" }), true);
    });

    it("is false when the keyword is absent", () => {
        assert.equal(filterOf(["dm:*"], ["@bot"]).isTrigger({ text: "just a normal message" }), false);
    });

    it("is false when no keywords are configured", () => {
        assert.equal(filterOf(["dm:*"], []).isTrigger({ text: "@bot trigger me" }), false);
        assert.equal(new ThreadFilter({}).isTrigger({ text: "@bot trigger me" }), false);
    });

    it("is false for empty, missing or null text", () => {
        const filter = filterOf(["dm:*"], ["@bot", "keyword"]);
        assert.equal(filter.isTrigger({ text: "" }), false);
        assert.equal(filter.isTrigger({}), false);
        assert.equal(filter.isTrigger({ text: null }), false);
    });

    it("any one of several keywords is enough", () => {
        const filter = filterOf(["dm:*"], ["urgent", "help", "broken"]);
        assert.equal(filter.isTrigger({ text: "system is broken" }), true);
        assert.equal(filter.isTrigger({ text: "need urgent attention" }), true);
        assert.equal(filter.isTrigger({ text: "everything is fine" }), false);
    });
});
