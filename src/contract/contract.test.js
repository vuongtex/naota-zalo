import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { cliTree, cliCalls, mcpTools } from "./dump.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const golden = (name) => JSON.parse(readFileSync(join(HERE, `${name}.json`), "utf8"));
// Round-trip through JSON so undefined values compare the way the stored file holds them.
const plain = (v) => JSON.parse(JSON.stringify(v));

describe("outside contract (what NAOTA and users see)", () => {
    it("CLI commands, arguments and options are unchanged", async () => {
        assert.deepEqual(plain(await cliTree()), golden("cliTree"));
    });
    it("MCP tool names and input schemas are unchanged", async () => {
        assert.deepEqual(plain(await mcpTools()), golden("mcpTools"));
    });
    it("each command calls Zalo and prints the same way", async () => {
        const now = plain(await cliCalls());
        const want = golden("cliCalls");
        assert.deepEqual(Object.keys(now).sort(), Object.keys(want).sort());
        for (const k of Object.keys(want)) assert.deepEqual(now[k], want[k], k);
    });
});
