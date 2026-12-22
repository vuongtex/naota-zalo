/**
 * Which parts of the contract moved: `node src/contract/diff.js [path prefix]`.
 * Prints the CLI paths and MCP tools whose snapshot differs from the stored one (optionally only those under a prefix).
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { cliTree, cliCalls, mcpTools } from "./dump.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const prefix = process.argv[2] || "";
const golden = (n) => JSON.parse(readFileSync(join(HERE, `${n}.json`), "utf8"));
const plain = (v) => JSON.parse(JSON.stringify(v));
let bad = 0;
const report = (kind, key, want, got) => {
    if (!key.startsWith(prefix) || isDeepStrictEqual(want, got)) return;
    bad++;
    console.log(`DIFF ${kind} ${key}\n  want: ${JSON.stringify(want)}\n  got:  ${JSON.stringify(got)}`);
};
const byPath = (list) => Object.fromEntries(list.map((e) => [e.path, e]));
const t0 = byPath(golden("cliTree"));
const t1 = byPath(plain(await cliTree()));
for (const k of new Set([...Object.keys(t0), ...Object.keys(t1)])) report("cli", k, t0[k], t1[k]);
const m0 = golden("mcpTools");
const m1 = plain(await mcpTools());
for (const k of new Set([...Object.keys(m0), ...Object.keys(m1)])) report("mcp", k, m0[k], m1[k]);
const c0 = golden("cliCalls");
const c1 = plain(await cliCalls());
for (const k of new Set([...Object.keys(c0), ...Object.keys(c1)])) report("run", k, c0[k], c1[k]);
console.log(bad ? `${bad} difference(s)` : "contract unchanged");
process.exit(bad ? 1 : 0);
