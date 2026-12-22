#!/usr/bin/env node

/**
 * naota-zalo: the Zalo command line and MCP server NAOTA runs (several
 * accounts, optional proxy). This file only builds the root command, wires
 * the shared pre-run step and attaches every command group.
 */

import { readFileSync } from "node:fs";
import { Command } from "commander";
import { registerAccountCommands } from "./commands/account.js";
import { registerAutoReplyCommands } from "./commands/auto-reply.js";
import { registerCatalogCommands } from "./commands/catalog.js";
import { registerConvCommands } from "./commands/conv.js";
import { registerFriendCommands } from "./commands/friend.js";
import { registerGroupCommands } from "./commands/group.js";
import { registerLabelCommands } from "./commands/label.js";
import { registerListenCommand } from "./commands/listen.js";
import { registerLoginCommands } from "./commands/login.js";
import { registerMCPCommands } from "./commands/mcp.js";
import { registerMsgCommands } from "./commands/msg.js";
import { registerOACommands } from "./commands/oa.js";
import { registerPollCommands } from "./commands/poll.js";
import { registerProfileCommands } from "./commands/profile.js";
import { registerQuickMsgCommands } from "./commands/quick-msg.js";
import { registerReminderCommands } from "./commands/reminder.js";
import { autoLogin } from "./core/zalo-client.js";
import { warning } from "./utils/output.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const DISCLAIMER =
    "This tool uses unofficial Zalo APIs (zca-js) — your account may be banned. Use at your own risk. | Tool này dùng API Zalo không chính thức (zca-js) — account có thể bị ban. Tự chịu trách nhiệm.";

/** Groups that must not trigger the saved-session login before they run. */
const NO_AUTO_LOGIN = new Set(["login", "account", "help", "version", "oa", "mcp"]);

/** Attached in this order, so `--help` lists them the same way. */
const COMMAND_GROUPS = [
    registerLoginCommands,
    registerMsgCommands,
    registerFriendCommands,
    registerGroupCommands,
    registerConvCommands,
    registerAccountCommands,
    registerProfileCommands,
    registerPollCommands,
    registerReminderCommands,
    registerAutoReplyCommands,
    registerQuickMsgCommands,
    registerLabelCommands,
    registerCatalogCommands,
    registerListenCommand,
    registerOACommands,
    registerMCPCommands,
];

const program = new Command();

/**
 * Runs before every action. ZALO_JSON_MODE=1 tells the rest of the code (and
 * zca-js log handling) to keep stdout clean: needed for --json piping and for
 * `mcp`, whose stdout is the protocol channel. In normal mode the risk warning
 * is shown, except for `oa`, which talks to Zalo's official API.
 */
async function beforeEachCommand(root) {
    const group = root.args?.[0] || root.name();
    const wantsJson = program.opts().json;

    if (wantsJson || group === "mcp") {
        process.env.ZALO_JSON_MODE = "1";
    } else if (group !== "oa") {
        warning(DISCLAIMER);
        console.log();
    }

    if (NO_AUTO_LOGIN.has(group)) return;
    await autoLogin(program.opts().json);
}

program
    .name("naota-zalo")
    .description("Automate Zalo from the command line: several accounts, proxies, bank transfer cards and QR payments")
    .version(version)
    .option("--json", "Print machine-readable JSON instead of human text")
    .hook("preAction", beforeEachCommand);

for (const register of COMMAND_GROUPS) register(program);

program.parse();
