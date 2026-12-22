/**
 * HTTP flavour of the naota-zalo MCP server (Streamable HTTP, stateless).
 *
 * Routes:
 *   POST /mcp    - every call gets its own throwaway McpServer + transport pair
 *   GET  /health - liveness probe, never behind the token
 * When a token is configured, every other path demands it in the Authorization header.
 */

import express from "express";
import { timingSafeEqual } from "crypto";
import { createRequire } from "module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const { version: PACKAGE_VERSION } = createRequire(import.meta.url)("../../package.json");

/** Positional order in which the register function expects its dependencies. */
const REGISTER_ARG_KEYS = ["api", "buffer", "filter", "config", "nameCache", "historyStore", "joinLog", "syncLog"];

/** Length of the scheme prefix ("Bearer ") that is skipped before comparing. */
const SCHEME_PREFIX_LENGTH = 7;

/**
 * Constant-time comparison of the presented header against the expected token.
 * The scheme word is dropped by position, not parsed.
 * @param {Buffer} expected
 * @param {string|undefined} header - raw Authorization header
 */
function headerCarriesToken(expected, header) {
    const presented = Buffer.from(header?.slice(SCHEME_PREFIX_LENGTH) || "", "utf8");
    if (presented.length !== expected.length) return false;
    return timingSafeEqual(presented, expected);
}

/** Express middleware: lets /health through, otherwise requires the token. */
function requireToken(authToken) {
    const expected = Buffer.from(authToken, "utf8");
    return (req, res, next) => {
        if (req.path === "/health" || headerCarriesToken(expected, req.headers.authorization)) {
            next();
            return;
        }
        res.status(401).json({ error: "Unauthorized" });
    };
}

/** POST /mcp handler: fresh server per request, torn down when the response closes. */
function handleMcpPost(registerToolsFn, deps) {
    return async (req, res) => {
        try {
            const mcp = new McpServer({ name: "naota-zalo", version: PACKAGE_VERSION });
            registerToolsFn(mcp, ...REGISTER_ARG_KEYS.map((key) => deps[key]));

            // No session id generator = stateless mode.
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
            res.on("close", () => {
                transport.close();
                mcp.close();
            });

            await mcp.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (err) {
            console.error("MCP HTTP error:", err);
            if (res.headersSent) return;
            const failure = { code: -32603, message: "Internal server error" };
            res.status(500).json({ jsonrpc: "2.0", error: failure, id: null });
        }
    };
}

/**
 * Start the HTTP MCP server.
 * @param {Function} registerToolsFn - attaches tools to an McpServer (same signature as registerTools)
 * @param {object} deps - { api, buffer, filter, config, nameCache?, historyStore?, joinLog?, syncLog? }
 * @param {number} port
 * @param {string|null} authToken - bearer token; falsy disables the check
 * @param {string} [host="127.0.0.1"]
 * @returns {import("http").Server}
 */
export function createHTTPServer(registerToolsFn, deps, port, authToken, host = "127.0.0.1") {
    const app = express().use(express.json());
    if (authToken) app.use(requireToken(authToken));

    app.post("/mcp", handleMcpPost(registerToolsFn, deps));
    app.get("/health", (_req, res) => {
        const threads = deps.buffer.getStats().length;
        res.json({ status: "ok", uptime: Math.floor(process.uptime()), threads });
    });

    const announce = () => console.error(`MCP HTTP server listening on ${host}:${port}`);
    return app.listen(port, host, announce);
}
