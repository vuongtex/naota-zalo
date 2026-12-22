/**
 * `oa listen`: a small local HTTP endpoint that receives Zalo Official Account
 * webhook events and prints them (one human line each, or raw JSON with --json
 * so another program can read the stream).
 *
 * Examples:
 *   naota-zalo oa listen --port 3000 --secret <oa-secret-key>
 *   naota-zalo oa listen --events follow,user_send_text
 *
 * Then set the webhook URL at developers.zalo.me to this machine's public
 * address plus the path (by default /webhook on port 3000).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { output, success, info, warning, error } from "../utils/output.js";

/** Largest request body accepted before the connection is dropped. */
const BODY_LIMIT_BYTES = 1024 * 1024;

const JSON_HEADERS = { "Content-Type": "application/json" };
const HTML_HEADERS = { "Content-Type": "text/html" };

/** Write a status (headers only when given) and finish the response. */
function reply(res, status, body, headers) {
    if (headers) res.writeHead(status, headers);
    else res.writeHead(status);
    res.end(body);
}

/**
 * One human-readable line per known event. The key order is also the list of
 * event names shown in the --events help text.
 */
const EVENT_LINES = {
    follow: (who) => success(`[follow] User ${who} followed OA`),
    unfollow: (who) => warning(`[unfollow] User ${who} unfollowed OA`),
    user_send_text: (who, text) => info(`[text] ${who}: ${text}`),
    user_send_image: (who) => info(`[image] ${who} sent an image`),
    user_send_file: (who) => info(`[file] ${who} sent a file`),
    user_send_location: (who) => info(`[location] ${who} sent location`),
    user_send_sticker: (who) => info(`[sticker] ${who} sent a sticker`),
    user_send_gif: (who) => info(`[gif] ${who} sent a GIF`),
    user_click_button: (who) => info(`[click] ${who} clicked a button`),
    user_click_link: (who) => info(`[link] ${who} clicked a link`),
};

const KNOWN_EVENTS = Object.keys(EVENT_LINES);

/** True when `signature` is the hex HMAC-SHA256 of `payload` under `key` (constant-time compare). */
function signatureMatches(payload, signature, key) {
    const expected = createHmac("sha256", key).update(payload).digest("hex");
    if (expected.length !== signature.length) return false;
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

/** Zalo sends the MAC in X-Zevent-Signature (or a plain `mac` header), sometimes as "mac=<hex>". */
function readSignature(headers) {
    const raw = headers["x-zevent-signature"] || headers.mac || "";
    return raw.startsWith("mac=") ? raw.slice("mac=".length) : raw;
}

/** HTML page carrying Zalo's site-verification meta tag. */
function verificationPage(code, bodyText) {
    return `<html><head><meta name="zalo-platform-site-verification" content="${code}" /></head><body>${bodyText}</body></html>`;
}

/** Print one received event in human form. */
function describeEvent(name, event) {
    const who = event.sender?.id || event.user_id || "N/A";
    const line = Object.hasOwn(EVENT_LINES, name) ? EVENT_LINES[name] : null;
    if (line) line(who, event.message?.text || "");
    else info(`[${name}] ${JSON.stringify(event).slice(0, 120)}`);
}

/** Build the request handler for the listener from the parsed CLI options. */
function makeWebhookHandler(opts, { port, allowed, isJson }) {
    const checkMac = Boolean(opts.verify && opts.secret);
    const underPath = (req) => Boolean(req.url?.startsWith(opts.path));

    function processEvent(req, res, payload) {
        if (checkMac) {
            const mac = readSignature(req.headers);
            if (!mac || !signatureMatches(payload, mac, opts.secret)) {
                const rejection = {
                    event_type: "error",
                    error: "Invalid or missing MAC",
                    timestamp: new Date().toISOString(),
                };
                output(rejection, isJson(), () => warning("Rejected: invalid MAC"));
                reply(res, 401, '{"error":"Invalid MAC"}');
                return;
            }
        }

        const event = JSON.parse(payload);
        const name = event.event_name || event.event_type || "unknown";
        if (allowed && !allowed.includes(name)) {
            reply(res, 200, '{"status":"filtered"}');
            return;
        }

        event._received_at = new Date().toISOString();
        output(event, isJson(), () => describeEvent(name, event));
        reply(res, 200, '{"status":"ok"}', JSON_HEADERS);
    }

    function collectPost(req, res) {
        let payload = "";
        let received = 0;
        req.on("data", (piece) => {
            received += piece.length;
            if (received > BODY_LIMIT_BYTES) {
                req.destroy();
                reply(res, 413, '{"error":"Payload too large"}');
                return;
            }
            payload += piece;
        });
        req.on("end", () => {
            try {
                processEvent(req, res, payload);
            } catch (failure) {
                error(`Parse error: ${failure.message}`);
                reply(res, 400, '{"error":"Invalid JSON"}');
            }
        });
    }

    return (req, res) => {
        // Zalo's subscription check: echo hub.challenge back as plain text.
        if (req.method === "GET" && underPath(req)) {
            const challenge = new URL(req.url, `http://localhost:${port}`).searchParams.get("hub.challenge");
            if (challenge) {
                if (!isJson()) info(`Webhook verified (challenge: ${challenge})`);
                reply(res, 200, challenge, { "Content-Type": "text/plain" });
                return;
            }
        }

        if (req.method === "POST" && underPath(req)) {
            collectPost(req, res);
            return;
        }

        if (opts.verifyDomain) {
            // Domain ownership can be proven with a verifier file or a meta tag on "/".
            if (req.url?.includes("zalo_verifier")) {
                reply(res, 200, verificationPage(opts.verifyDomain, "zalo verification"), HTML_HEADERS);
                if (!isJson()) info(`Served domain verification for: ${req.url}`);
                return;
            }
            if (req.url === "/") {
                reply(res, 200, verificationPage(opts.verifyDomain, "Zalo OA Webhook"), HTML_HEADERS);
                return;
            }
        }

        // Anything else doubles as a health check.
        reply(res, 200, JSON.stringify({ status: "ok", webhook: opts.path }), JSON_HEADERS);
    };
}

/** Parse --events: "all" means no filter, otherwise a trimmed list of names. */
function parseEventFilter(value) {
    if (value === "all") return null;
    return value.split(",").map((name) => name.trim());
}

function printBanner(port, opts, allowed) {
    const macState = opts.verify && opts.secret ? "enabled" : "disabled";
    const eventList = allowed ? allowed.join(", ") : "all";
    success(`OA webhook listener started on port ${port}`);
    info(`Webhook URL: http://localhost:${port}${opts.path}`);
    info(`Events: ${eventList}`);
    info(`MAC verify: ${macState}`);
    console.log();
    info("Configure this URL at developers.zalo.me → Webhook settings");
    info("Press Ctrl+C to stop\n");
}

export function registerOAListenCommand(oaCommand, program) {
    oaCommand
        .command("listen")
        .description("Run a local HTTP endpoint that prints incoming OA webhook events (follows, messages, clicks...)")
        .option("-p, --port <port>", "Port to listen on", "3000")
        .option("-s, --secret <key>", "OA secret key used to check each request's MAC (see developers.zalo.me)")
        .option("--no-verify", "Accept requests without checking the MAC (unsafe)")
        .option("-e, --events <list>", `Only show these events, comma-separated: ${KNOWN_EVENTS.join(",")}`, "all")
        .option("--path <path>", "URL path that receives webhook calls", "/webhook")
        .option("--verify-domain <code>", "Zalo domain verification code (served at /zalo_verifier<code>.html)")
        .action(async (opts) => {
            const isJson = () => program.opts().json;
            const port = Number(opts.port);
            const allowed = parseEventFilter(opts.events);

            if (opts.verify && !opts.secret) {
                warning("No --secret provided. MAC verification disabled. Use --secret for security.");
            }

            const server = createServer(makeWebhookHandler(opts, { port, allowed, isJson }));
            server.listen(port, () => {
                if (!isJson()) printBanner(port, opts, allowed);
            });

            const stop = () => {
                if (!isJson()) info("\nShutting down listener...");
                server.close();
                process.exit(0);
            };
            process.on("SIGINT", stop);
            process.on("SIGTERM", stop);

            // Serve until the process receives a signal.
            await new Promise(() => {});
        });
}
