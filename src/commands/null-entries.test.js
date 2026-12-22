/** One empty entry in Zalo's answer must not cost the whole list. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";

const HOME = fs.mkdtempSync(join(tmpdir(), "nz-null-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const { __setSessionForTests, clearSession } = await import("../core/zalo-client.js");
const { registerConvCommands } = await import("./conv.js");
const { registerGroupCommands } = await import("./group.js");
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

async function run(api, ...argv) {
    const program = new Command().option("--json").exitOverride();
    registerConvCommands(program);
    registerGroupCommands(program);
    __setSessionForTests(api, "999");
    const lines = [];
    const { error, log } = console;
    console.log = (...a) => lines.push(a.join(" "));
    console.error = console.log;
    try {
        await program.parseAsync(["node", "x", ...argv]);
    } finally {
        Object.assign(console, { error, log });
        clearSession();
    }
    return lines.join("\n");
}

const groups = {
    getAllGroups: async () => ({ gridVerMap: { g1: 1, g2: 1 } }),
    getGroupInfo: async () => ({ gridInfoMap: { g1: null, g2: { name: "Lớp", totalMember: 3 } } }),
    getAllFriends: async () => [],
};

test("group list and conv recent keep the other groups", async () => {
    for (const command of [
        ["group", "list"],
        ["conv", "recent"],
    ]) {
        const rows = JSON.parse(await run(groups, "--json", ...command));
        assert.deepEqual(
            rows.map((r) => [r.threadId, r.name, r.memberCount]),
            [
                ["g1", "?", 0],
                ["g2", "Lớp", 3],
            ],
        );
    }
});

test("group invite-boxes prints ? for a missing group or inviter", async () => {
    const api = { getGroupInviteBoxList: async () => ({ total: 1, invitations: [{ groupInfo: null }] }) };
    assert.match(await run(api, "group", "invite-boxes"), /\? {2}"\?" from \?/);
});
