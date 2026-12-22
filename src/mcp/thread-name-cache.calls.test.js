// Pins how ThreadNameCache talks to the Zalo API at start-up and the details of its entries.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ThreadNameCache } from "./thread-name-cache.js";

describe("ThreadNameCache start-up calls", () => {
    it("asks group info in batches of 50 and keeps going after a failed batch", async () => {
        const ids = Array.from({ length: 120 }, (_, i) => `g${i}`);
        const batches = [];
        const api = {
            getAllGroups: async () => ({ gridVerMap: Object.fromEntries(ids.map((id) => [id, "1"])) }),
            getGroupInfo: async (batch) => {
                batches.push(batch);
                if (batches.length === 2) throw new Error("boom");
                return {
                    gridInfoMap: Object.fromEntries(
                        batch.map((id) => [id, id === "g0" ? {} : { name: id, totalMember: 3 }]),
                    ),
                };
            },
            getAllFriends: async () => [
                { userId: "u1" },
                { displayName: "no id" },
                { userId: "u2", displayName: "", zaloName: "" },
            ],
        };
        const cache = new ThreadNameCache();
        await cache.init(api);
        assert.deepEqual(
            batches.map((b) => [b[0], b.length]),
            [
                ["g0", 50],
                ["g50", 50],
                ["g100", 20],
            ],
        );
        assert.deepEqual(cache.get("g0"), { name: "?", type: "group", memberCount: 0 });
        assert.equal(cache.get("g60"), null);
        assert.deepEqual(cache.get("u1"), { name: "?", type: "dm" });
        assert.deepEqual(cache.get("u2"), { name: "?", type: "dm" });
        assert.equal(cache.size, 72);
    });

    it("a non-array friends reply is treated as empty", async () => {
        const cache = new ThreadNameCache();
        await cache.init({ getAllGroups: async () => null, getAllFriends: async () => ({ x: 1 }) });
        assert.equal(cache.ready, true);
        assert.equal(cache.size, 0);
    });

    it("set on a new id defaults to a group named ?", () => {
        const cache = new ThreadNameCache();
        cache.set("a", { memberCount: 2 });
        assert.deepEqual(cache.get("a"), { name: "?", type: "group", memberCount: 2 });
    });

    it("ensureGroupName returns the cached name without calling, and null when there is no getGroupInfo", async () => {
        const cache = new ThreadNameCache();
        cache.noteGroupName(7, " Bảy ");
        assert.equal(await cache.ensureGroupName({ getGroupInfo: () => assert.fail("no call") }, 7), "Bảy");
        assert.equal(await cache.ensureGroupName({}, "g1"), null);
        assert.equal(await cache.ensureGroupName(null, ""), null);
    });

    it("ensureGroupName omits memberCount when the reply has none, and noteGroupName clears a back-off", async () => {
        const cache = new ThreadNameCache();
        const t = 0;
        let fail = true;
        const api = {
            getGroupInfo: async (id) => {
                if (fail) throw new Error("x");
                return { gridInfoMap: { [id]: { name: " Tên " } } };
            },
        };
        assert.equal(await cache.ensureGroupName(api, "g", { now: () => t }), null);
        cache.noteGroupName("g", "N");
        cache.set("g", { name: "?" });
        fail = false;
        assert.equal(await cache.ensureGroupName(api, "g", { now: () => t }), "Tên");
        assert.deepEqual(cache.get("g"), { name: "Tên", type: "group" });
    });

    it("search sorts prefix matches first, then by normalized name, and matches đ as d", async () => {
        const cache = new ThreadNameCache();
        cache.set("1", { name: "Kho Đông", type: "group" });
        cache.set("2", { name: "Đông Anh", type: "dm" });
        cache.set("3", { name: "đông bắc", type: "group" });
        assert.deepEqual(
            cache.search("DONG").map((r) => r.threadId),
            ["2", "3", "1"],
        );
        assert.deepEqual(cache.search("dong", "all", 2)[0], { threadId: "2", name: "Đông Anh", type: "dm" });
    });
});
