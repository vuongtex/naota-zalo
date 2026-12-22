import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ThreadNameCache } from "./thread-name-cache.js";

/** Fake zca-js API serving a fixed set of groups (id → info) and friends. */
function fakeApi(groups = {}, friends = []) {
    return {
        async getAllGroups() {
            const gridVerMap = {};
            for (const id of Object.keys(groups)) gridVerMap[id] = 1;
            return { gridVerMap };
        },
        async getGroupInfo(batch) {
            const gridInfoMap = {};
            for (const id of batch) if (groups[id]) gridInfoMap[id] = groups[id];
            return { gridInfoMap };
        },
        async getAllFriends() {
            return friends;
        },
    };
}

const failing = (message) => async () => {
    throw new Error(message);
};

describe("ThreadNameCache", () => {
    let cache;
    beforeEach(() => {
        cache = new ThreadNameCache();
    });

    it("is empty and not ready before init", () => {
        assert.equal(cache.ready, false);
        assert.equal(cache.size, 0);
        assert.equal(cache.get("x"), null);
        assert.equal(cache.getName("x"), null);
    });

    it("init stores groups with member counts and friends as dm entries", async () => {
        const groups = {
            ga: { name: "Khách sỉ Đà Nẵng", totalMember: 42 },
            gb: { name: "Kho Bình Dương", totalMember: 7 },
        };
        const friends = [
            { userId: "fa", displayName: "Chị Hạnh", zaloName: "Hanh" },
            { userId: "fb", zaloName: "Tuấn" },
        ];
        await cache.init(fakeApi(groups, friends));
        assert.equal(cache.size, 4);
        assert.equal(cache.ready, true);
        assert.equal(cache.getName("gb"), "Kho Bình Dương");
        assert.deepEqual(cache.get("ga"), { name: "Khách sỉ Đà Nẵng", type: "group", memberCount: 42 });
        assert.equal(cache.getName("fb"), "Tuấn", "zaloName is used when there is no displayName");
        assert.deepEqual(cache.get("fa"), { name: "Chị Hạnh", type: "dm" });
    });

    it("init still finishes when both list calls throw", async () => {
        await cache.init({ getAllGroups: failing("network error"), getAllFriends: failing("network error") });
        assert.deepEqual([cache.ready, cache.size], [true, 0]);
    });

    describe("search", () => {
        const groups = {
            s1: { name: "Đội Marketing", totalMember: 6 },
            s2: { name: "Giao hàng tỉnh - GH", totalMember: 11 },
            s3: { name: "Giao hàng nội thành", totalMember: 4 },
            s4: { name: "Bếp trung tâm", totalMember: 9 },
        };
        const friends = [{ userId: "f1", displayName: "Giao Thị Lan", zaloName: "Lan" }];
        beforeEach(() => cache.init(fakeApi(groups, friends)));

        it("matches without accents, sorted alphabetically", () => {
            const names = cache.search("giao hang").map((r) => r.name);
            assert.deepEqual(names, ["Giao hàng nội thành", "Giao hàng tỉnh - GH"]);
        });

        it("matches with accents too", () => {
            const hits = cache.search("Giao hàng");
            assert.equal(hits.length, 2);
            assert.ok(hits.every((r) => r.type === "group"));
        });

        it("can be limited to groups or to private chats", () => {
            const onlyGroups = cache.search("Giao", "group");
            assert.ok(onlyGroups.every((r) => r.type === "group"));
            assert.equal(onlyGroups.length, 2);
            const onlyDms = cache.search("Giao", "dm");
            assert.deepEqual(
                onlyDms.map((r) => r.name),
                ["Giao Thị Lan"],
            );
        });

        it("honours the limit", () => {
            assert.equal(cache.search("Giao", "all", 1).length, 1);
        });

        it("no match gives an empty list", () => {
            assert.deepEqual(cache.search("khong-co-ten-nay"), []);
        });

        it("names starting with the query come first", () => {
            assert.equal(cache.search("doi")[0].name, "Đội Marketing");
            assert.deepEqual(
                cache.search("g").map((r) => r.threadId),
                ["s3", "s2", "f1", "s4", "s1"],
            );
        });
    });

    describe("set", () => {
        it("merges into an existing entry", async () => {
            await cache.init(fakeApi({ g1: { name: "Old Name", totalMember: 5 } }));
            cache.set("g1", { name: "New Name" });
            assert.deepEqual(cache.get("g1"), { name: "New Name", type: "group", memberCount: 5 });
        });

        it("creates a missing entry", () => {
            cache.set("new1", { name: "New Group", type: "group", memberCount: 3 });
            assert.deepEqual(cache.get("new1"), { name: "New Group", type: "group", memberCount: 3 });
        });
    });

    // 1.12.0: groups joined after start-up used to stay nameless until a restart.
    describe("ensureGroupName", () => {
        it("asks Zalo once for an unknown group, even for a burst, then serves it from the cache", async () => {
            let asked = 0;
            const api = {
                async getGroupInfo(id) {
                    asked++;
                    return { gridInfoMap: { [id]: { name: "Nhóm 4 Vĩnh Cửu", totalMember: 9 } } };
                },
            };
            assert.equal(cache.needsName("g9"), true);
            const burst = await Promise.all([cache.ensureGroupName(api, "g9"), cache.ensureGroupName(api, "g9")]);
            assert.deepEqual(burst, ["Nhóm 4 Vĩnh Cửu", "Nhóm 4 Vĩnh Cửu"]);
            assert.equal(asked, 1);
            assert.deepEqual(cache.get("g9"), { name: "Nhóm 4 Vĩnh Cửu", type: "group", memberCount: 9 });
            assert.equal(cache.needsName("g9"), false);
            assert.equal(await cache.ensureGroupName(api, "g9"), "Nhóm 4 Vĩnh Cửu");
            assert.equal(asked, 1);
        });

        it("a '?' name still counts as unknown", async () => {
            cache.set("g8", { type: "group" });
            assert.equal(cache.getName("g8"), "?");
            assert.equal(cache.needsName("g8"), true);
            assert.equal(
                await cache.ensureGroupName(
                    { getGroupInfo: async () => ({ gridInfoMap: { g8: { name: "Kho" } } }) },
                    "g8",
                ),
                "Kho",
            );
        });

        it("resolves null on failure and waits out the back-off before asking again", async () => {
            let asked = 0;
            let clock = 1000;
            const api = {
                async getGroupInfo() {
                    asked++;
                    throw new Error("rate limited");
                },
            };
            const opts = { retryMs: 60000, now: () => clock };
            assert.equal(await cache.ensureGroupName(api, "g7", opts), null);
            assert.equal(await cache.ensureGroupName(api, "g7", opts), null);
            assert.equal(asked, 1);
            clock += 60001;
            assert.equal(await cache.ensureGroupName(api, "g7", opts), null);
            assert.equal(asked, 2);
        });

        it("resolves null when Zalo never answers", async () => {
            const api = { getGroupInfo: () => new Promise(() => {}) };
            assert.equal(await cache.ensureGroupName(api, "g6", { timeoutMs: 20 }), null);
            assert.equal(cache.needsName("g6"), true);
        });

        it("a reply that lacks the name stores nothing", async () => {
            assert.equal(await cache.ensureGroupName({ getGroupInfo: async () => ({ gridInfoMap: {} }) }, "g5"), null);
            assert.equal(cache.get("g5"), null);
        });
    });

    describe("noteGroupName", () => {
        it("keeps a name from an event and ignores blank names or ids", () => {
            cache.noteGroupName("g4", "Tên mới");
            assert.equal(cache.getName("g4"), "Tên mới");
            cache.noteGroupName("g4", "");
            assert.equal(cache.getName("g4"), "Tên mới");
            cache.noteGroupName("", "x");
            assert.equal(cache.size, 1);
        });
    });
});
