/**
 * `oa init`: guided first-time setup for a Zalo Official Account.
 *
 * A person runs it bare and answers the prompts. A coding agent passes
 * --app-id (which switches every prompt off) plus whatever else it needs:
 *
 *   naota-zalo oa init
 *   naota-zalo oa init --app-id <id> --secret <key> --tunnel ngrok --port 3000
 *   naota-zalo oa init --app-id <id> --secret <key> --webhook-url https://your-server.com/webhook
 *   naota-zalo --json oa init --app-id <id> --secret <key> --skip-webhook
 *
 * The steps are: save app credentials, OAuth login, check the OA profile,
 * (people only) a checklist for developers.zalo.me, then the webhook.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { getOAuthUrl, exchangeCode, getOAProfile, loadOACreds, saveOACreds } from "../core/oa-client.js";
import { openExternal, hasExecutable } from "../utils/open-external.js";
import { output, success, info, warning, error } from "../utils/output.js";
import { escapeHtml } from "../utils/html-escape.js";

const OAUTH_CALLBACK_PORT = 3456;
const OAUTH_WAIT_MS = 120_000;

const HTML_UTF8 = { "Content-Type": "text/html; charset=utf-8" };

/** Ask one question on the terminal; an empty (trimmed) answer becomes `fallback`. */
function prompt(question, fallback = "") {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((done) => {
        rl.question(question, (answer) => {
            rl.close();
            done(answer.trim() || fallback);
        });
    });
}

/** Print each line with console.log, in order. */
function printLines(lines) {
    for (const line of lines) console.log(line);
}

const WIZARD_TITLE = [
    "",
    "  ╔══════════════════════════════════════════╗",
    "  ║   Zalo Official Account — Setup Wizard  ║",
    "  ╚══════════════════════════════════════════╝",
    "",
];

const CHECKLIST_BOX = [
    "  ┌──────────────────────────────────────────────────────────┐",
    "  │  □ Official Account → Thiết lập chung → Callback URL    │",
    "  │    Set to: http://localhost:3456/callback                │",
    "  │  □ Đăng ký sử dụng API → Official Account API → ON      │",
    "  │  □ Official Account → Chọn quyền → tick all → Lưu       │",
    "  └──────────────────────────────────────────────────────────┘",
];

/** Menu shown when the person has not picked a webhook mode. `pick` is the number they type. */
const WEBHOOK_MODES = [
    { pick: 1, mode: "ngrok", label: "ngrok       — auto tunnel (easiest)" },
    { pick: 2, mode: "cloudflared", label: "cloudflared — Cloudflare Tunnel" },
    { pick: 3, mode: "server", label: "Own server  — VPS with public IP" },
    { pick: 4, mode: "n8n", label: "n8n         — n8n webhook node" },
    { pick: 5, mode: "none", label: "Skip" },
];

const SERVER_DEPLOY_STEPS = [
    "npm install -g https://codeload.github.com/vuongtex/naota-zalo/tar.gz/refs/heads/main",
    "naota-zalo oa setup <access-token>",
    "naota-zalo oa listen -p 3000 -s <secret>\n",
];

/** [command, what it does] rows of the closing cheat sheet. */
const CHEAT_SHEET = [
    ["naota-zalo oa whoami", "OA profile"],
    ["naota-zalo oa msg text <uid> <text>", "Send message"],
    ["naota-zalo oa follower list", "List followers"],
    ["naota-zalo oa listen -p 3000", "Webhook listener"],
    ["naota-zalo oa refresh", "Refresh token"],
    ["naota-zalo --json oa whoami", "JSON output"],
];

/** Draw the cheat sheet: a box 57 columns wide inside, text indented by two. */
function cheatSheetBox() {
    const inner = 57;
    const row = (text) => `  │  ${text.padEnd(inner - 2)}│`;
    const commands = CHEAT_SHEET.map(([cmd, note]) => row(`${cmd.padEnd(Math.max(30, cmd.length + 2))}# ${note}`));
    return [
        `  ┌${"─".repeat(inner)}┐`,
        row("Quick Reference:"),
        row(""),
        ...commands,
        row(""),
        row("Note: Some APIs need OA tier upgrade."),
        row("See: https://zalo.cloud/oa/pricing"),
        `  └${"─".repeat(inner)}┘`,
    ];
}

/** Page holding Zalo's site-verification meta tag. */
function verifierHtml(code, bodyText) {
    return `<html><head><meta name="zalo-platform-site-verification" content="${code}" /></head><body>${bodyText}</body></html>`;
}

/**
 * Open the Zalo consent page and wait on a local callback server for the
 * redirect; exchange the code for tokens and store them. Resolves with the
 * token response; rejects on a refused consent, a token error or after 2 min.
 */
function loginWithBrowser(appId, secretKey, oaId, port = OAUTH_CALLBACK_PORT) {
    const redirectUri = `http://localhost:${port}/callback`;
    openExternal(getOAuthUrl(appId, redirectUri));

    return new Promise((resolve, reject) => {
        const finish = (res, status, html, settle) => {
            res.writeHead(status, HTML_UTF8);
            res.end(html);
            clearTimeout(giveUp);
            callback.close();
            settle();
        };

        const callback = createServer(async (req, res) => {
            if (!req.url?.startsWith("/callback")) {
                res.writeHead(404);
                res.end();
                return;
            }
            const query = new URL(req.url, `http://localhost:${port}`).searchParams;
            const code = query.get("code");
            const oaFromZalo = query.get("oa_id");

            if (!code) {
                const reason = query.get("error_description") || "No authorization code";
                finish(res, 400, `<h2>Login failed</h2><p>${escapeHtml(reason)}</p>`, () => reject(new Error(reason)));
                return;
            }

            try {
                const tokens = await exchangeCode(code, appId, secretKey, redirectUri);
                if (tokens.error) {
                    const detail = tokens.error_description || tokens.error_name;
                    throw new Error(`Token error ${tokens.error}: ${detail}`);
                }
                const stored = {
                    accessToken: tokens.access_token,
                    refreshToken: tokens.refresh_token,
                    expiresIn: tokens.expires_in,
                    oaId: oaFromZalo || oaId,
                };
                saveOACreds(stored, oaId);
                finish(res, 200, "<h2>Login successful!</h2><p>Return to terminal.</p>", () => resolve(tokens));
            } catch (failure) {
                finish(res, 500, `<h2>Login failed</h2><p>${escapeHtml(failure.message)}</p>`, () => reject(failure));
            }
        });

        callback.listen(port);
        const giveUp = setTimeout(() => {
            callback.close();
            reject(new Error("Login timed out (2 min)"));
        }, OAUTH_WAIT_MS);
    });
}

/**
 * Minimal webhook endpoint used while setting up a tunnel: answers Zalo's
 * domain check from the stored verify code and logs incoming events.
 */
function setupWebhookServer(oaId) {
    const okJson = (res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"status":"ok"}');
    };
    const sendHtml = (res, html) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(html);
    };

    return createServer((req, res) => {
        if (req.url?.includes("zalo_verifier")) {
            sendHtml(res, verifierHtml(loadOACreds(oaId)?.verifyCode || "placeholder", "zalo verification"));
            return;
        }
        if (req.url === "/") {
            sendHtml(res, verifierHtml(loadOACreds(oaId)?.verifyCode || "", "Zalo OA Webhook"));
            return;
        }
        if (req.method !== "POST" || !req.url?.startsWith("/webhook")) {
            okJson(res);
            return;
        }

        let raw = "";
        req.on("data", (piece) => (raw += piece));
        req.on("end", () => {
            try {
                const event = JSON.parse(raw);
                const kind = event.event_name || "unknown";
                const from = event.sender?.id || "N/A";
                const text = event.message?.text || "";
                info(kind === "user_send_text" ? `[text] ${from}: ${text}` : `[${kind}] from ${from}`);
            } catch {
                // Zalo's "test webhook" button posts a body that is not JSON.
            }
            okJson(res);
        });
    });
}

/** How each tunnel program is started and how its public URL is spotted in its output. */
const TUNNELS = {
    ngrok: {
        args: (port) => ["http", String(port), "--log", "stdout", "--log-format", "json"],
        streams: ["stdout"],
        textMode: true,
        urlPattern: /"url":"(https:\/\/[^"]+)"/,
        waitMs: 10000,
    },
    cloudflared: {
        args: (port) => ["tunnel", "--url", `http://localhost:${Number(port)}`],
        streams: ["stdout", "stderr"],
        textMode: false,
        urlPattern: /(https:\/\/[^\s]+\.trycloudflare\.com)/,
        waitMs: 15000,
    },
};

/** Launch ngrok or cloudflared for `port`; resolves with the public https URL. */
function openTunnel(name, port) {
    const spec = TUNNELS[name];
    return new Promise((resolve, reject) => {
        const child = spawn(name, spec.args(port), { shell: false, windowsHide: true });
        let found = false;
        if (spec.textMode) child.stdout.setEncoding("utf8");

        const watch = (chunk) => {
            if (found) return;
            const hit = String(chunk).match(spec.urlPattern);
            if (!hit) return;
            found = true;
            resolve(hit[1]);
        };
        child.on("error", (e) => {
            if (!found) reject(new Error(`${name} failed to start: ${e.message}`));
        });
        for (const stream of spec.streams) child[stream].on("data", watch);

        setTimeout(() => {
            if (!found) reject(new Error(`${name} timeout`));
        }, spec.waitMs);
    });
}

/** Step 1: work out App ID and secret (flags, stored copy or prompts) and save them. */
async function collectCredentials(ctx) {
    const { opts, agent, stored } = ctx;
    let appId = opts.appId;
    let secretKey = opts.secret;

    // Only reachable without --app-id, i.e. with a person at the keyboard.
    if (!appId && stored?.appId) {
        const answer = await prompt(`  Found existing App ID: ${stored.appId}. Reuse? (Y/n) `, "y");
        if (answer.toLowerCase() === "y") {
            appId = stored.appId;
            secretKey = secretKey || stored.secretKey;
        }
    }

    if (!appId) {
        info("Step 1/5 — App Credentials");
        console.log("  Go to https://developers.zalo.me → select your app\n");
        appId = await prompt("  App ID: ");
        if (!appId) {
            error("App ID is required.");
            return false;
        }
    }

    if (!secretKey && agent) {
        error("--secret is required in non-interactive mode");
        return false;
    }
    if (!secretKey) {
        secretKey = await prompt("  Secret Key: ");
        if (!secretKey) {
            error("Secret Key is required.");
            return false;
        }
    }

    saveOACreds({ appId, secretKey }, opts.oaId);
    ctx.result.steps.push("credentials_saved");
    if (!agent) success("Credentials saved\n");
    ctx.appId = appId;
    ctx.secretKey = secretKey;
    return true;
}

/** Step 2: OAuth login unless skipped or (for people) declined because a token exists. */
async function signIn(ctx) {
    const { opts, agent, stored, result } = ctx;
    const hasToken = Boolean(stored?.accessToken);
    const skip = opts.skipLogin || (hasToken && agent);

    let wanted = !skip;
    if (wanted && hasToken && !agent) {
        const answer = await prompt("  Already logged in. Re-login? (y/N) ", "n");
        wanted = answer.toLowerCase() === "y";
    }

    if (!wanted) {
        result.steps.push("login_skipped");
        if (!agent) success("Using existing token");
        return true;
    }

    if (!agent) {
        info("Step 2/5 — OAuth Login");
        console.log("  Starting OAuth flow — browser will open...\n");
    }
    try {
        const tokens = await loginWithBrowser(ctx.appId, ctx.secretKey, opts.oaId);
        result.steps.push("oauth_login_ok");
        result.expiresIn = tokens.expires_in;
        if (!agent) {
            const hours = Math.round((tokens.expires_in || 86400) / 3600);
            success(`Logged in! Token expires in ${hours}h`);
        }
        return true;
    } catch (failure) {
        ctx.fail(failure.message, `Login failed: ${failure.message}`);
        return false;
    }
}

/** Ask Zalo for the OA profile to prove the token works; failure is only a warning. */
async function checkProfile(ctx) {
    const { opts, agent, result } = ctx;
    try {
        const reply = await getOAProfile(opts.oaId);
        const oa = reply.data || reply;
        result.oa = { name: oa.name, id: oa.oa_id, followers: oa.num_follower };
        result.steps.push("profile_verified");
        if (!agent) success(`Connected to OA: ${oa.name} (${oa.num_follower} followers)\n`);
    } catch (failure) {
        if (!agent) warning(`Could not verify OA profile: ${failure.message}`);
        result.steps.push("profile_verify_failed");
    }
}

/** Step 3 (people only): settings to tick at developers.zalo.me. */
async function showChecklist() {
    info("Step 3/5 — Prerequisite Checklist");
    console.log("  Verify these at developers.zalo.me:\n");
    printLines(CHECKLIST_BOX);
    await prompt("\n  Done? Press Enter to continue...");
    console.log();
}

/** Let the person pick a webhook mode from the numbered menu (anything unknown means ngrok). */
async function chooseWebhookMode() {
    info("Step 4/5 — Webhook Setup");
    console.log("  How will you expose your webhook?\n");
    WEBHOOK_MODES.forEach(({ pick, label }, i) => {
        const gap = i === WEBHOOK_MODES.length - 1 ? "\n" : "";
        console.log(`  [${pick}] ${label}${gap}`);
    });
    const picked = Number(await prompt("  Choose (1-5, default 1): ", "1"));
    return WEBHOOK_MODES.find((m) => m.pick === picked)?.mode ?? "ngrok";
}

/** n8n: people paste the URL of their Zalo OA Webhook trigger node. */
async function useN8n(ctx) {
    if (!ctx.agent) {
        info("n8n: Install n8n-nodes-zalo-oa-integration");
        info("Use 'Zalo OA Webhook' trigger node in n8n.");
        const url = await prompt("  Your n8n webhook URL: ");
        if (url) {
            saveOACreds({ webhookUrl: url }, ctx.opts.oaId);
            success(`Saved: ${url}`);
        }
    }
    ctx.result.steps.push("n8n_configured");
}

/** Own server: show the deploy commands, store its URL, optionally explain domain verification. */
async function useOwnServer(ctx) {
    if (!ctx.agent) {
        info("Deploy on your server:");
        for (const step of SERVER_DEPLOY_STEPS) console.log(`    ${step}`);
        const url = await prompt("  Server webhook URL: ");
        if (url) {
            saveOACreds({ webhookUrl: url }, ctx.opts.oaId);
            ctx.result.webhookUrl = url;
            success(`Saved: ${url}`);
            const help = await prompt("  Domain verification help? (y/N) ", "n");
            const code = help.toLowerCase() === "y" ? await prompt("  Verification code: ") : "";
            if (code) {
                console.log(`\n  Meta tag: <meta name="zalo-platform-site-verification" content="${code}" />`);
                console.log(`  Or serve at: /zalo_verifier${code}.html\n`);
            }
        }
    }
    ctx.result.steps.push("server_configured");
}

/** ngrok / cloudflared: start the local endpoint, open the tunnel, store the public webhook URL. */
async function useTunnel(ctx, mode) {
    const { opts, agent, result } = ctx;
    const program = mode === "cloudflared" ? "cloudflared" : "ngrok";

    if (!(await hasExecutable(program))) {
        const message = `${program} not found. Install: brew install ${program}`;
        ctx.fail(message, message);
        return false;
    }

    const port = Number(opts.port) || 3000;
    if (!agent) console.log(`\n  Starting listener + ${program}...\n`);
    setupWebhookServer(opts.oaId).listen(port);
    result.steps.push("listener_started");
    if (!agent) success(`Listener on port ${port}`);

    try {
        const publicUrl = await openTunnel(program, port);
        const webhookUrl = `${publicUrl}/webhook`;
        saveOACreds({ webhookUrl }, opts.oaId);
        result.steps.push("tunnel_started");
        result.tunnelUrl = publicUrl;
        result.webhookUrl = webhookUrl;

        if (agent) {
            if (opts.verifyCode) {
                saveOACreds({ verifyCode: opts.verifyCode }, opts.oaId);
                result.steps.push("verify_code_saved");
            }
            return true;
        }

        success(`Tunnel: ${publicUrl}`);
        console.log();
        info("At developers.zalo.me:");
        const todo = [
            `Xác thực domain: ${publicUrl.replace("https://", "")}`,
            `Webhook URL: ${webhookUrl}`,
            "Bật events: user_send_text, follow, etc\n",
        ];
        todo.forEach((item, i) => console.log(`  ${i + 1}. ${item}`));

        const verifyCode = await prompt("  Verification code: ");
        if (verifyCode) {
            saveOACreds({ verifyCode }, opts.oaId);
            success("Code saved — click 'Xác thực' in Zalo");
        }
        await prompt("\n  Webhook setup done? Press Enter...");
        return true;
    } catch (failure) {
        ctx.fail(failure.message, `Tunnel failed: ${failure.message}`);
        return false;
    }
}

/** Step 4: webhook. Returns false when the wizard must stop. */
async function configureWebhook(ctx) {
    const { opts, agent, result } = ctx;

    if (opts.skipWebhook) {
        result.steps.push("webhook_skipped");
        if (!agent) info("Webhook setup skipped.\n");
        return true;
    }

    if (opts.webhookUrl) {
        // Already hosted elsewhere (VPS, n8n...): just remember it.
        const { webhookUrl, verifyCode } = opts;
        saveOACreds({ webhookUrl }, opts.oaId);
        if (verifyCode) saveOACreds({ verifyCode }, opts.oaId);
        result.steps.push("webhook_url_saved");
        result.webhookUrl = webhookUrl;
        if (!agent) {
            success(`Webhook URL saved: ${webhookUrl}`);
            info("Set this at developers.zalo.me → Webhook\n");
        }
        return true;
    }

    let mode = opts.tunnel;
    if (!mode && !agent) mode = await chooseWebhookMode();
    mode = mode || "ngrok";

    switch (mode) {
        case "none":
            result.steps.push("webhook_skipped");
            if (!agent) info("Skipped. Run 'naota-zalo oa listen' when ready.\n");
            return true;
        case "n8n":
            await useN8n(ctx);
            return true;
        case "server":
            await useOwnServer(ctx);
            return true;
        default:
            return useTunnel(ctx, mode);
    }
}

/** Step 5: report. With a webhook in place (and no --json) keep serving until Ctrl+C. */
async function finishUp(ctx) {
    const { result } = ctx;
    result.steps.push("complete");

    if (ctx.json()) {
        output(result, true);
        return;
    }

    console.log();
    info("Setup complete!\n");
    printLines([...cheatSheetBox(), ""]);

    if (!result.webhookUrl) return;
    info("Webhook listener running. Ctrl+C to stop.\n");
    // The tunnel/listener started above keeps serving; never resolve.
    await new Promise(() => {});
}

export function registerOAInitCommand(oaCommand, program) {
    oaCommand
        .command("init")
        .description("Guided Zalo OA setup; prompts a person, or runs unattended for an agent when --app-id is given")
        .option("--oa-id <id>", "Name of this OA when several are configured", "default")
        .option("--app-id <id>", "Zalo app ID (turns off all prompts)")
        .option("--secret <key>", "Zalo app secret key (needed with --app-id)")
        .option("--tunnel <type>", "How to expose the webhook without prompts: ngrok | cloudflared | none")
        .option("--webhook-url <url>", "Use a webhook URL you already host (VPS, n8n...)")
        .option("--verify-code <code>", "Domain verification code from Zalo")
        .option("-p, --port <port>", "Local port for the webhook listener", "3000")
        .option("--skip-webhook", "Do not set up a webhook")
        .option("--skip-login", "Keep the stored token instead of logging in")
        .action(async (opts) => {
            const result = { steps: [], ok: true };
            const json = () => program.opts().json;
            const ctx = {
                opts,
                result,
                json,
                agent: Boolean(opts.appId),
                stored: loadOACreds(opts.oaId),
                /** Mark the run failed, print `shown`, and emit the result in --json mode. */
                fail(reason, shown) {
                    result.ok = false;
                    result.error = reason;
                    error(shown);
                    if (json()) output(result, true);
                },
            };

            if (!ctx.agent) printLines(WIZARD_TITLE);

            if (!(await collectCredentials(ctx))) return;
            if (!(await signIn(ctx))) return;
            await checkProfile(ctx);
            if (!ctx.agent) await showChecklist();
            if (!(await configureWebhook(ctx))) return;
            await finishUp(ctx);
        });
}
