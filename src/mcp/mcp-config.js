/**
 * MCP settings, persisted as JSON at ~/.zalo-agent-cli/mcp-config.json.
 * Missing or unreadable files silently fall back to the built-in defaults.
 */

import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { CONFIG_DIR } from "../core/credentials.js";

const CONFIG_PATH = join(CONFIG_DIR, "mcp-config.json");

/** Sections whose keys are merged one by one instead of replaced wholesale. */
const MERGED_SECTIONS = ["notify", "limits", "media"];

/** Milliseconds per duration unit understood by parseDuration. */
const UNIT_MS = { ms: 1, s: 1000, m: 60 * 1000, h: 60 * 60 * 1000 };

/**
 * Built-in defaults. A new object is built on every call, so callers may mutate it.
 * Key order matters: the limits block is printed as JSON at startup.
 */
export function getDefaultConfig() {
    const limits = {
        maxMessagesPerPoll: 20,
        autoDigestThreshold: 50,
        // in-memory buffer: messages older or beyond this count are trimmed
        bufferMaxAge: "2h",
        bufferMaxSize: 500,
        // history store: how many messages to keep per conversation
        historyMaxPerThread: 2000,
        // on connect, how many pages of older messages to pull per thread type,
        // and how long to wait for each page
        historyBackfillPages: 5,
        historyBackfillPageTimeout: "8s",
    };
    return {
        watchThreads: ["dm:*", "group:*"],
        mode: "manual",
        triggerKeywords: ["@bot"],
        notify: { enabled: false, thread: null, on: ["dm"], cooldown: "5m" },
        limits,
        // downloadDir null means ~/.zalo-agent-cli/media/
        media: { downloadDir: null, autoOpen: true },
    };
}

/**
 * Read the config file and lay it over the defaults. Top-level keys from the file
 * win; the notify/limits/media sections are merged key by key.
 * @returns {object}
 */
export function loadMCPConfig() {
    const defaults = getDefaultConfig();
    try {
        const stored = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
        const merged = { ...defaults, ...stored };
        for (const section of MERGED_SECTIONS) {
            merged[section] = { ...defaults[section], ...stored[section] };
        }
        return merged;
    } catch {
        return defaults;
    }
}

/**
 * Write the config file (pretty-printed, 2-space indent), creating the folder if needed.
 * @param {object} config
 */
export function saveMCPConfig(config) {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
}

/**
 * Turn "2h" / "5m" / "30s" / "250ms" / "750" into milliseconds.
 * Numbers are returned as-is; a bare digit string counts as ms; anything else gives 0.
 * @param {string|number} duration
 * @returns {number}
 */
export function parseDuration(duration) {
    if (typeof duration === "number") return duration;
    const parts = /^(\d+)\s*(h|m|s|ms)?$/i.exec(String(duration));
    if (parts === null) return 0;
    const [, amount, unit = "ms"] = parts;
    return Number.parseInt(amount, 10) * UNIT_MS[unit.toLowerCase()];
}
