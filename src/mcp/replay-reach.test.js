import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lastKnownBefore, OVERLAP_WINDOW_MS, reachedKnownPast } from "./replay-reach.js";

const list = (threadType, ...times) => times.map((timestamp) => ({ threadType, timestamp }));

describe("replay reach", () => {
    it("finds the newest saved message of the kind from before the outage", () => {
        const threads = [list("group", 10, 50, 120), list("group", 70), list("dm", 90), []];
        assert.equal(lastKnownBefore(threads, "group", 100), 70);
        assert.equal(lastKnownBefore(threads, "dm", 100), 90);
        assert.equal(lastKnownBefore(threads, "dm", 90), null);
    });

    it("expects nothing back from long before the outage", () => {
        assert.equal(lastKnownBefore([list("dm", 5)], "dm", 6 + OVERLAP_WINDOW_MS), null);
        assert.equal(lastKnownBefore([list("dm", 5)], "dm", 5 + OVERLAP_WINDOW_MS), 5);
    });

    it("an empty or short replay has not reached it; one going past it has", () => {
        assert.equal(reachedKnownPast({ oldestTs: null }, 70), false);
        assert.equal(reachedKnownPast({ oldestTs: 71 }, 70), false);
        assert.equal(reachedKnownPast({ oldestTs: 70 }, 70), true);
        assert.equal(reachedKnownPast({ oldestTs: null }, null), true);
    });
});
