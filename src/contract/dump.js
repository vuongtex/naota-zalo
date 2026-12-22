/**
 * Contract snapshot of naota-zalo's outside behaviour, used to prove a rewrite changed nothing a caller sees:
 *  - cliTree():  every command path with its arguments and options (flags, defaults), no help prose;
 *  - cliCalls(): each leaf command run once against a recording fake Zalo API, with what it called and printed;
 *  - mcpTools(): every MCP tool name with its JSON input schema (descriptions removed).
 * `node src/contract/dump.js --write` stores the snapshot next to this file; contract.test.js compares against it.
 *
 * SAFETY: the home folder is moved to a fresh temp folder BEFORE any naota-zalo module loads, so nothing here
 * can touch the real ~/.zalo-agent-cli (sessions, accounts). The run aborts if the config folder is not inside it.
 */
import { existsSync, readdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const SANDBOX = mkdtempSync(join(tmpdir(), "nz-contract-"));
process.env.HOME = SANDBOX;
process.env.USERPROFILE = SANDBOX;
process.env.TZ = "UTC";
process.env.ZALO_JSON_MODE = "1";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

async function assertSandboxed() {
    const { CONFIG_DIR } = await import("../core/credentials.js");
    if (!resolve(CONFIG_DIR).startsWith(resolve(SANDBOX))) {
        throw new Error(`contract run refused: config folder ${CONFIG_DIR} is outside the sandbox ${SANDBOX}`);
    }
}

async function freshProgram() {
    const { Command } = await import("commander");
    const program = new Command();
    program.name("naota-zalo").option("--json", "json").exitOverride();
    const dir = join(SRC, "commands");
    for (const f of readdirSync(dir).sort()) {
        if (!f.endsWith(".js") || f.endsWith(".test.js")) continue;
        const mod = await import(pathToFileURL(join(dir, f)).href);
        for (const [name, fn] of Object.entries(mod)) {
            // oa-init / oa-listen take (oaCommand, program) and are attached by oa.js itself
            if (typeof fn === "function" && /^register.*Commands?$/.test(name) && fn.length === 1) fn(program);
        }
    }
    return program;
}

function describeCmd(cmd, path) {
    const out = [
        {
            path: path.join(" "),
            aliases: cmd.aliases(),
            args: cmd.registeredArguments.map((a) => ({ name: a.name(), required: a.required, variadic: a.variadic })),
            options: cmd.options
                .map((o) => ({
                    flags: o.flags,
                    default: o.defaultValue ?? null,
                    mandatory: !!o.mandatory,
                    negate: o.negate,
                }))
                .sort((a, b) => a.flags.localeCompare(b.flags)),
        },
    ];
    for (const sub of cmd.commands) out.push(...describeCmd(sub, [...path, sub.name()]));
    return out;
}

export async function cliTree() {
    const program = await freshProgram();
    const all = [];
    for (const c of program.commands) all.push(...describeCmd(c, [c.name()]));
    return all.sort((a, b) => a.path.localeCompare(b.path));
}

// Long-running, interactive, local-account or network-only commands are described, not run.
const NOT_RUN = /^(listen|mcp|login|oa|account|msg history)( |$)/;

// zca-js keeps one file per API method. The fake answers only to those, so a command calling a method that does
// not exist fails here the way it does against the real library.
const ZCA_APIS = join(dirname(fileURLToPath(import.meta.resolve("zca-js"))), "apis");
// Still in zca-js, but Zalo closed its address: every call answers 404.
const CLOSED = new Set(["getGroupChatHistory"]);
const isRealMethod = (name) => existsSync(join(ZCA_APIS, `${name}.js`));

function fakeApi(calls) {
    const added = new Set(); // methods the command itself registers through api.custom()
    return new Proxy(
        {},
        {
            get(_t, prop) {
                if (prop === "then" || typeof prop === "symbol") return undefined;
                if (prop === "listener") return { on() {}, start() {}, stop() {}, off() {} };
                if (!isRealMethod(prop) && !added.has(prop)) return undefined;
                return async (...args) => {
                    if (prop === "custom") return void added.add(args[0]);
                    if (CLOSED.has(prop)) throw new Error("Request failed with status code 404");
                    calls.push([prop, ...args.map((a) => (typeof a === "function" ? "<fn>" : a))]);
                    return { fake: prop, data: [], items: [], status: 0 };
                };
            },
        },
    );
}

/**
 * Paths built from the working folder differ per machine and per OS: write them as `<CWD>/name`.
 * @param {object} value
 * @param {string} [cwd]
 */
export function maskCwd(value, cwd = process.cwd()) {
    const text = JSON.stringify(value);
    const escaped = JSON.stringify(cwd).slice(1, -1);
    const masked = text
        .split(escaped)
        .join("<CWD>")
        .replace(/<CWD>((?:\\\\|\/)[^"]*)/g, (_m, rest) => "<CWD>" + rest.replace(/\\\\/g, "/"));
    return JSON.parse(masked);
}

function argsFor(entry) {
    return entry.args.filter((a) => a.required).map((a) => (/id/i.test(a.name) ? "123" : "1"));
}

async function runOne(entry, withOptions) {
    const { __setSessionForTests, clearSession } = await import("../core/zalo-client.js");
    const program = await freshProgram();
    const calls = [];
    __setSessionForTests(fakeApi(calls), "999");
    const argv = ["--json", ...entry.path.split(" "), ...argsFor(entry)];
    if (withOptions) {
        for (const o of entry.options) {
            const long = o.flags.split(/[ ,|]+/).find((s) => s.startsWith("--"));
            if (!long || long.startsWith("--no-")) continue;
            argv.push(long);
            if (/[<[]/.test(o.flags)) argv.push("1");
        }
    }
    const out = [];
    const orig = {
        log: console.log,
        error: console.error,
        warn: console.warn,
        exit: process.exit,
        write: process.stdout.write,
    };
    console.log = (...a) => out.push(["out", a.map(String).join(" ")]);
    console.error = (...a) => out.push(["err", a.map(String).join(" ")]);
    console.warn = (...a) => out.push(["err", a.map(String).join(" ")]);
    // Only text is ours: under `node --test` the runner reports through this same stdout in binary chunks.
    process.stdout.write = (s, ...rest) =>
        typeof s === "string" ? (out.push(["out", s]), true) : orig.write.call(process.stdout, s, ...rest);
    let exitCode = null;
    process.exit = (c) => {
        exitCode = c ?? 0;
        throw new Error("__exit__");
    };
    let thrown = null;
    const RealDate = globalThis.Date;
    const FIXED = 1767225600000; // 2026-01-01T00:00:00Z, so times in the output do not move between runs
    globalThis.Date = class extends RealDate {
        constructor(...a) {
            super(...(a.length ? a : [FIXED]));
        }
        static now() {
            return FIXED;
        }
    };
    try {
        await Promise.race([
            program.parseAsync(["node", "naota-zalo", ...argv]),
            new Promise((r) => setTimeout(r, 1500)),
        ]);
    } catch (e) {
        if (e.message !== "__exit__") thrown = e.code || e.message;
    } finally {
        globalThis.Date = RealDate;
        Object.assign(console, { log: orig.log, error: orig.error, warn: orig.warn });
        process.exit = orig.exit;
        process.stdout.write = orig.write;
        clearSession();
    }
    // Colour codes are dropped so a chalk change does not count; the sandbox path is masked.
    const clean = out.map(([k, s]) => [
        k,
        s
            .replace(/\x1b\[[0-9;]*m/g, "")
            .split(SANDBOX)
            .join("<HOME>"),
    ]);
    const code = exitCode ?? process.exitCode ?? null;
    process.exitCode = undefined;
    return maskCwd({ argv: argv.join(" "), calls, out: clean, exitCode: code, thrown });
}

export async function cliCalls() {
    await assertSandboxed();
    const tree = await cliTree();
    const leaves = tree.filter((e) => !tree.some((o) => o.path.startsWith(e.path + " ")));
    const res = {};
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        throw new Error("network disabled in contract run");
    };
    try {
        for (const e of leaves) {
            if (NOT_RUN.test(e.path)) continue;
            res[e.path] = { bare: await runOne(e, false), all: await runOne(e, true) };
        }
    } finally {
        globalThis.fetch = realFetch;
        process.exitCode = undefined;
    }
    return res;
}

function stripDescriptions(v) {
    if (Array.isArray(v)) return v.map(stripDescriptions);
    if (v && typeof v === "object") {
        const o = {};
        for (const [k, x] of Object.entries(v)) if (k !== "description" && k !== "$schema") o[k] = stripDescriptions(x);
        return o;
    }
    return v;
}

export async function mcpTools() {
    const { z } = await import("zod");
    const { registerTools } = await import("../mcp/mcp-tools.js");
    const tools = {};
    const server = {
        registerTool(name, spec) {
            const shape = spec.inputSchema;
            const schema = shape ? z.toJSONSchema(shape instanceof z.ZodType ? shape : z.object(shape)) : null;
            tools[name] = { inputSchema: stripDescriptions(schema), annotations: spec.annotations ?? null };
        },
    };
    registerTools(server, {}, {}, {}, { limits: {} }, null, null, null, null);
    return tools;
}

if (process.argv[2] === "--write") {
    const s = { cliTree: await cliTree(), mcpTools: await mcpTools(), cliCalls: await cliCalls() };
    for (const [k, v] of Object.entries(s)) writeFileSync(join(HERE, `${k}.json`), JSON.stringify(v, null, 2) + "\n");
    process.stderr.write("contract snapshot written\n");
    process.exit(0);
}
