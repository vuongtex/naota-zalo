import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the home folder at a throwaway directory before any src module is loaded,
// so CONFIG_DIR never resolves to the real ~/.zalo-agent-cli.
const sandboxHome = mkdtempSync(join(tmpdir(), "naota-zalo-cfg-"));
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;

const { getDefaultConfig, loadMCPConfig, saveMCPConfig, parseDuration } = await import("./mcp-config.js");
const { CONFIG_DIR } = await import("../core/credentials.js");
const configFile = join(CONFIG_DIR, "mcp-config.json");

const POLL_LIMITS = { maxMessagesPerPoll: 20, autoDigestThreshold: 50 };
const BUFFER_LIMITS = { bufferMaxAge: "2h", bufferMaxSize: 500 };
const HISTORY_LIMITS = { historyMaxPerThread: 2000, historyBackfillPages: 5, historyBackfillPageTimeout: "8s" };

const EXPECTED_DEFAULTS = {
    watchThreads: ["dm:*", "group:*"],
    mode: "manual",
    triggerKeywords: ["@bot"],
    notify: { enabled: false, thread: null, on: ["dm"], cooldown: "5m" },
    limits: { ...POLL_LIMITS, ...BUFFER_LIMITS, ...HISTORY_LIMITS },
    media: { downloadDir: null, autoOpen: true },
};

describe("mcp-config sandbox", () => {
    it("resolves the config folder inside the sandboxed home", () => {
        assert.equal(CONFIG_DIR, join(sandboxHome, ".zalo-agent-cli"));
    });
});

describe("getDefaultConfig", () => {
    it("returns the documented defaults", () => {
        assert.deepEqual(getDefaultConfig(), EXPECTED_DEFAULTS);
    });

    it("keeps the limits keys in their printed order", () => {
        assert.deepEqual(Object.keys(getDefaultConfig().limits), [
            ...Object.keys(POLL_LIMITS),
            ...Object.keys(BUFFER_LIMITS),
            ...Object.keys(HISTORY_LIMITS),
        ]);
    });

    it("hands out a fresh object every call", () => {
        const a = getDefaultConfig();
        a.notify.on.push("group");
        a.limits.bufferMaxSize = 1;
        assert.deepEqual(getDefaultConfig(), EXPECTED_DEFAULTS);
    });
});

describe("loadMCPConfig / saveMCPConfig", () => {
    before(() => rmSync(CONFIG_DIR, { recursive: true, force: true }));
    after(() => {
        process.env.HOME = savedEnv.HOME;
        process.env.USERPROFILE = savedEnv.USERPROFILE;
        rmSync(sandboxHome, { recursive: true, force: true });
    });

    it("falls back to defaults when no file exists", () => {
        assert.equal(existsSync(configFile), false);
        assert.deepEqual(loadMCPConfig(), EXPECTED_DEFAULTS);
    });

    it("creates the folder and writes pretty JSON (2-space indent)", () => {
        const cfg = { mode: "auto", notify: { enabled: true } };
        saveMCPConfig(cfg);
        assert.equal(readFileSync(configFile, "utf-8"), JSON.stringify(cfg, null, 2));
    });

    it("merges saved values over defaults, one level deep for notify/limits/media", () => {
        saveMCPConfig({
            mode: "auto",
            watchThreads: ["dm:42"],
            extra: { keep: 1 },
            notify: { enabled: true, thread: "g1" },
            limits: { bufferMaxSize: 9 },
            media: { autoOpen: false },
        });
        const cfg = loadMCPConfig();
        assert.equal(cfg.mode, "auto");
        assert.deepEqual(cfg.watchThreads, ["dm:42"]);
        assert.deepEqual(cfg.triggerKeywords, ["@bot"]);
        assert.deepEqual(cfg.extra, { keep: 1 });
        assert.deepEqual(cfg.notify, { enabled: true, thread: "g1", on: ["dm"], cooldown: "5m" });
        assert.equal(cfg.limits.bufferMaxSize, 9);
        assert.equal(cfg.limits.maxMessagesPerPoll, 20);
        assert.equal(cfg.limits.historyBackfillPageTimeout, "8s");
        assert.deepEqual(cfg.media, { downloadDir: null, autoOpen: false });
    });

    it("keeps default sections when the saved file omits them", () => {
        saveMCPConfig({ mode: "auto" });
        const cfg = loadMCPConfig();
        assert.deepEqual(cfg, { ...EXPECTED_DEFAULTS, mode: "auto" });
    });

    it("returns defaults when the file is not valid JSON", () => {
        writeFileSync(configFile, "{ not json", "utf-8");
        assert.deepEqual(loadMCPConfig(), EXPECTED_DEFAULTS);
    });

    it("returns defaults when the file holds JSON null", () => {
        writeFileSync(configFile, "null", "utf-8");
        assert.deepEqual(loadMCPConfig(), EXPECTED_DEFAULTS);
    });
});

describe("parseDuration", () => {
    it("passes numbers through unchanged", () => {
        assert.equal(parseDuration(1234), 1234);
        assert.equal(parseDuration(0), 0);
        assert.equal(parseDuration(-5), -5);
        assert.equal(parseDuration(1.5), 1.5);
    });

    it("understands h, m, s and ms suffixes", () => {
        assert.equal(parseDuration("2h"), 7200000);
        assert.equal(parseDuration("5m"), 300000);
        assert.equal(parseDuration("30s"), 30000);
        assert.equal(parseDuration("250ms"), 250);
    });

    it("treats a bare number string as milliseconds", () => {
        assert.equal(parseDuration("750"), 750);
    });

    it("is case-insensitive and allows spaces before the unit", () => {
        assert.equal(parseDuration("2H"), 7200000);
        assert.equal(parseDuration("3 M"), 180000);
        assert.equal(parseDuration("10 MS"), 10);
    });

    it("returns 0 for anything it cannot read", () => {
        for (const bad of ["", "abc", "5d", "1.5h", "-3s", " 5m", "5m ", null, undefined, "m"]) {
            assert.equal(parseDuration(bad), 0, `input ${JSON.stringify(bad)}`);
        }
    });
});
