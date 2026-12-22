import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createHTTPServer } from "./mcp-http-transport.js";
import { SERVER_VERSION } from "./mcp-server.js";

const pkgVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const INIT_BODY = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};

/** Spin up the HTTP server on a random local port; returns base URL, call log and closer. */
async function start(authToken, registerImpl) {
    const seen = [];
    const register =
        registerImpl ||
        ((...args) => {
            seen.push(args);
        });
    const deps = {
        api: "API",
        buffer: { getStats: () => [{}, {}, {}] },
        filter: "FILTER",
        config: "CONFIG",
        nameCache: "NAMES",
        historyStore: "HISTORY",
        joinLog: "JOINS",
        syncLog: "SYNC",
    };
    const origError = console.error;
    console.error = () => {};
    const server = createHTTPServer(register, deps, 0, authToken);
    await once(server, "listening");
    console.error = origError;
    const { address, port } = server.address();
    return {
        server,
        seen,
        deps,
        base: `http://${address}:${port}`,
        close: () => new Promise((r) => server.close(r)),
    };
}

function postInit(base, headers = {}) {
    return fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(INIT_BODY),
    });
}

/** Read an MCP reply that may come back either as JSON or as one SSE event. */
async function readRpc(res) {
    const text = await res.text();
    if ((res.headers.get("content-type") || "").includes("text/event-stream")) {
        const line = text.split("\n").find((l) => l.startsWith("data:"));
        return JSON.parse(line.slice(5));
    }
    return JSON.parse(text);
}

describe("SERVER_VERSION", () => {
    it("is the package version", () => {
        assert.equal(SERVER_VERSION, pkgVersion);
    });
});

describe("createHTTPServer without a token", () => {
    let ctx;
    before(async () => {
        ctx = await start(null);
    });
    after(() => ctx.close());

    it("binds to 127.0.0.1 by default", () => {
        assert.equal(ctx.server.address().address, "127.0.0.1");
    });

    it("answers initialize with the naota-zalo name and package version", async () => {
        const res = await postInit(ctx.base);
        assert.equal(res.status, 200);
        const msg = await readRpc(res);
        assert.equal(msg.id, 1);
        assert.deepEqual(msg.result.serverInfo, { name: "naota-zalo", version: pkgVersion });
    });

    it("passes every dependency to the register function in order", async () => {
        const before = ctx.seen.length;
        await (await postInit(ctx.base)).text();
        const args = ctx.seen[before];
        assert.equal(typeof args[0].registerTool, "function");
        assert.equal(args.length, 9);
        assert.equal(args[2], ctx.deps.buffer);
        assert.deepEqual([args[1], ...args.slice(3)], ["API", "FILTER", "CONFIG", "NAMES", "HISTORY", "JOINS", "SYNC"]);
    });

    it("reports health with status, uptime and buffered thread count", async () => {
        const res = await fetch(`${ctx.base}/health`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(Object.keys(body), ["status", "uptime", "threads"]);
        assert.equal(body.status, "ok");
        assert.ok(Number.isInteger(body.uptime));
        assert.equal(body.threads, 3);
    });

    it("does not serve GET /mcp", async () => {
        const res = await fetch(`${ctx.base}/mcp`);
        assert.equal(res.status, 404);
        await res.text();
    });
});

describe("createHTTPServer with a token", () => {
    let ctx;
    before(async () => {
        ctx = await start("s3cret-token");
    });
    after(() => ctx.close());

    it("rejects a request without Authorization", async () => {
        const res = await postInit(ctx.base);
        assert.equal(res.status, 401);
        assert.deepEqual(await res.json(), { error: "Unauthorized" });
    });

    it("rejects a wrong token, including one of a different length", async () => {
        for (const auth of ["Bearer s3cret-tokex", "Bearer short", "Bearer s3cret-token-longer"]) {
            const res = await postInit(ctx.base, { authorization: auth });
            assert.equal(res.status, 401, auth);
            assert.deepEqual(await res.json(), { error: "Unauthorized" });
        }
    });

    it("accepts the right bearer token", async () => {
        const res = await postInit(ctx.base, { authorization: "Bearer s3cret-token" });
        assert.equal(res.status, 200);
        const msg = await readRpc(res);
        assert.equal(msg.result.serverInfo.name, "naota-zalo");
    });

    it("only looks at what follows the first 7 characters of the header", async () => {
        const res = await postInit(ctx.base, { authorization: "Token: s3cret-token" });
        assert.equal(res.status, 200);
        await res.text();
    });

    it("guards unknown paths too", async () => {
        const res = await fetch(`${ctx.base}/anything`);
        assert.equal(res.status, 401);
        assert.deepEqual(await res.json(), { error: "Unauthorized" });
    });

    it("leaves /health open", async () => {
        const res = await fetch(`${ctx.base}/health`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).status, "ok");
    });
});

describe("createHTTPServer failures", () => {
    let ctx;
    before(async () => {
        ctx = await start(null, () => {
            throw new Error("boom");
        });
    });
    after(() => ctx.close());

    it("answers 500 with a JSON-RPC internal error when setup throws", async () => {
        const origError = console.error;
        const logged = [];
        console.error = (...a) => logged.push(a);
        let res;
        try {
            res = await postInit(ctx.base);
        } finally {
            console.error = origError;
        }
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), {
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
        });
        assert.equal(logged[0][0], "MCP HTTP error:");
    });
});

describe("createHTTPServer host", () => {
    it("logs the listening address to stderr", async () => {
        const origError = console.error;
        const logged = [];
        console.error = (...a) => logged.push(a.join(" "));
        const server = createHTTPServer(() => {}, { buffer: { getStats: () => [] } }, 0, null, "127.0.0.1");
        await once(server, "listening");
        await new Promise((r) => setImmediate(r));
        console.error = origError;
        assert.ok(
            logged.some((l) => l === "MCP HTTP server listening on 127.0.0.1:0"),
            logged.join("|"),
        );
        await new Promise((r) => server.close(r));
    });
});
