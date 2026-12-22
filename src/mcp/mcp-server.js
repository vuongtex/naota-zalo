/**
 * Stdio flavour of the naota-zalo MCP server.
 *
 * One long-lived McpServer is bound to this process's stdin/stdout. Because stdout
 * carries nothing but protocol frames, every diagnostic line here goes to stderr.
 */

import { createRequire } from "module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./mcp-tools.js";

const manifest = createRequire(import.meta.url)("../../package.json");

/** Version string this server announces to MCP clients (taken from package.json). */
export const SERVER_VERSION = manifest.version;

/**
 * Build the MCP server, attach every Zalo tool, and connect it over stdio.
 *
 * Arguments are forwarded untouched to registerTools; the optional trailing ones
 * (name cache, history store, group join log, sync log) may be left undefined.
 *
 * @param {object} api - zca-js API instance
 * @param {import("./message-buffer.js").MessageBuffer} buffer
 * @param {import("./thread-filter.js").ThreadFilter} filter
 * @param {object} config - loaded MCP config
 * @param {import("./thread-name-cache.js").ThreadNameCache} [nameCache]
 * @param {import("./history-store.js").HistoryStore} [historyStore]
 * @param {import("./group-joins.js").GroupJoinLog} [joinLog]
 * @param {import("./sync-log.js").SyncLog} [syncLog]
 * @returns {Promise<McpServer>} the connected server
 */
export async function createMCPServer(api, buffer, filter, config, nameCache, historyStore, joinLog, syncLog) {
    const mcp = new McpServer({ name: "naota-zalo", version: SERVER_VERSION });
    registerTools(mcp, api, buffer, filter, config, nameCache, historyStore, joinLog, syncLog);

    await mcp.connect(new StdioServerTransport());
    console.error("[mcp-server] MCP server connected via stdio transport");
    return mcp;
}
