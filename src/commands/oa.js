/**
 * `naota-zalo oa ...`: drive a Zalo Official Account through its REST API (v3.0, uploads on v2.0).
 *
 * This tree has nothing to do with the personal-account session that zca-js keeps: an OA is
 * authorised with its own OAuth access token, stored by core/oa-client.js. Every command here
 * is a thin shell around one client call: parse the arguments, call, then either print the raw
 * JSON (--json) or a short human summary on stderr.
 */

import { resolve as absolutePath } from "node:path";
import { registerOAListenCommand } from "./oa-listen.js";
import { registerOAInitCommand } from "./oa-init.js";
import * as api from "../core/oa-client.js";
import { success, error, info, warning, output } from "../utils/output.js";
import { escapeHtml } from "../utils/html-escape.js";

const OA_FLAG = "--oa-id <id>";
const KIND_FLAG = "-m, --msg-type <type>";
const LOGIN_WAIT_MS = 2 * 60 * 1000;

/** Hours until a token lapses; Zalo omits expires_in now and then, a day is the usual lifetime. */
const lifetimeHours = (seconds) => Math.round((seconds || 86400) / 3600);

/** Message for a failed OAuth token exchange or refresh. */
const tokenProblem = (label, reply) => `${label} ${reply.error}: ${reply.error_description || reply.error_name}`;

/** Placeholder used by the one-line summaries when a field is empty. */
const orNA = (value) => value || "N/A";

/**
 * Wrap a command body so any thrown error is printed (never rethrown).
 * `afterError` gets the error plus the command arguments, for extra hints.
 */
function guarded(body, afterError) {
    return async (...args) => {
        try {
            await body(...args);
        } catch (problem) {
            error(problem.message);
            if (afterError) afterError(problem, ...args);
        }
    };
}

/** Add the shared multi-OA selector to a command. */
function forOA(cmd, text = "Saved OA profile to act on") {
    return cmd.option(OA_FLAG, text, "default");
}

/** Add the message category selector used by every send command. */
function withKind(cmd) {
    return cmd.option(KIND_FLAG, "Message category: cs | transaction | promotion", "cs");
}

/** Add offset plus a page-size option (named --count or --limit) with its default. */
function paged(cmd, sizeFlag, sizeDefault) {
    return cmd
        .option("--offset <n>", "How many items to skip", "0")
        .option(`--${sizeFlag} <n>`, "How many items to return", sizeDefault);
}

/** Print each row of a list on stdout with a caller-supplied formatter. */
function listRows(rows, toLine) {
    for (const row of rows) console.log(`  - ${toLine(row)}`);
}

export function registerOACommands(program) {
    const asJson = () => program.opts().json;

    /** Print `result`; in human mode run `summary`, or just a check line when it is a string. */
    const show = (result, summary) => {
        const human = typeof summary === "string" ? () => success(summary) : summary;
        output(result, asJson(), human);
    };

    /** Command whose last argument is a JSON document handed straight to one client call. */
    const jsonCommand = (parent, spec, about, call, doneText) =>
        forOA(parent.command(spec).description(about)).action(
            guarded(async (...args) => {
                const opts = args[args.length - 2];
                const doc = JSON.parse(args[args.length - 3]);
                const head = args.slice(0, -3);
                show(await call(...head, doc, opts.oaId), doneText);
            }),
        );

    const oa = program.command("oa").description("Work with a Zalo Official Account (OA API v3.0)");

    // ── Sign-in ─────────────────────────────────────────────────────

    oa.command("login")
        .description("Authorise an OA with OAuth: show the consent link and catch the redirect locally")
        .requiredOption("--app-id <id>", "App ID from developers.zalo.me")
        .requiredOption("--secret <key>", "App secret key of that app")
        .option("-p, --port <port>", "Port for the local redirect listener", "3456")
        .option("--callback-host <host>", "Public base URL when running on a server (e.g. https://your-vps.com)")
        .option(OA_FLAG, "Name to store this OA under (several OAs can coexist)", "default")
        .action(async (opts) => startOAuthLogin(opts, asJson));

    forOA(oa.command("refresh").description("Get a fresh access token from the saved refresh token")).action(
        guarded(async (opts) => {
            const saved = api.loadOACreds(opts.oaId);
            if (!saved?.refreshToken || !saved?.appId || !saved?.secretKey) {
                throw new Error("Missing credentials. Run: naota-zalo oa login --app-id <id> --secret <key>");
            }
            const reply = await api.refreshAccessToken(saved.refreshToken, saved.appId, saved.secretKey);
            if (reply.error) throw new Error(tokenProblem("Refresh error", reply));
            api.saveOACreds(
                {
                    accessToken: reply.access_token,
                    // Zalo may leave it out; the stored one is then still the only way to refresh again.
                    refreshToken: reply.refresh_token || saved.refreshToken,
                    expiresIn: reply.expires_in,
                },
                opts.oaId,
            );
            show({ ok: true, expires_in: reply.expires_in }, () =>
                success(`Token refreshed. Expires in ${lifetimeHours(reply.expires_in)}h`),
            );
        }),
    );

    forOA(
        oa.command("setup <access-token>").description("Store an access token you already have, without OAuth"),
        "Name to store this OA under (several OAs can coexist)",
    ).action(
        guarded(async (token, opts) => {
            api.saveOAToken(token, opts.oaId);
            show({ ok: true, oaId: opts.oaId }, `OA token saved for "${opts.oaId}"`);
        }),
    );

    forOA(oa.command("whoami").description("Print the profile of the signed-in OA")).action(
        guarded(async (opts) => {
            const result = await api.getOAProfile(opts.oaId);
            show(result, () => {
                const p = result.data || result;
                info(`OA: ${orNA(p.name)} (ID: ${orNA(p.oa_id)})`);
                if (p.description) info(`Description: ${p.description}`);
                if (p.num_follower !== null && p.num_follower !== undefined) info(`Followers: ${p.num_follower}`);
            });
        }),
    );

    // ── Messages to followers ───────────────────────────────────────

    const msg = oa.command("msg").description("Message people who follow the OA");

    forOA(withKind(msg.command("text <user-id> <text>").description("Send a plain text message"))).action(
        guarded(async (userId, text, opts) => {
            show(await api.sendText(userId, text, opts.msgType, opts.oaId), "Text message sent");
        }),
    );

    forOA(
        withKind(
            msg
                .command("image <user-id>")
                .description("Send a picture, by public URL or by an uploaded attachment id")
                .option("--image-url <url>", "Public address of the picture")
                .option("--image-id <id>", "attachment_id returned by 'oa upload image'"),
        ),
    ).action(
        guarded(async (userId, opts) => {
            const picture = { imageUrl: opts.imageUrl, imageId: opts.imageId };
            show(await api.sendImage(userId, picture, opts.msgType, opts.oaId), "Image message sent");
        }),
    );

    forOA(
        withKind(
            msg
                .command("file <user-id> [file-id]")
                .description("Send a file: give a token from 'oa upload file', or --file <path> to upload it first")
                .option("-f, --file <path>", "Local file to upload, then send"),
        ),
    ).action(
        guarded(
            async (userId, fileId, opts) => {
                if (!opts.file && !fileId) throw new Error("Provide an uploaded <file-id> token or --file <path>");
                if (!opts.file) {
                    show(await api.sendFile(userId, fileId, opts.msgType, opts.oaId), "File message sent");
                    return;
                }
                const sent = await api.uploadAndSendFile(userId, absolutePath(opts.file), opts.msgType, opts.oaId);
                show({ ...sent.result, fileToken: sent.fileToken }, `File uploaded and sent (${sent.fileToken})`);
            },
            (problem, userId) => {
                // The upload itself went through, so tell the user how to resend with the same token.
                if (!problem.fileToken) return;
                info(`File is already uploaded — retry the send without re-uploading:`);
                info(`  naota-zalo oa msg file ${userId} ${problem.fileToken}`);
            },
        ),
    );

    forOA(
        withKind(
            msg
                .command("list <user-id> <elements-json>")
                .description('Send a list message; elements-json looks like \'[{"title":"...", "subtitle":"..."}]\''),
        ),
    ).action(
        guarded(async (userId, elementsJson, opts) => {
            const items = JSON.parse(elementsJson);
            show(await api.sendList(userId, items, opts.msgType, opts.oaId), "List message sent");
        }),
    );

    forOA(msg.command("status <message-id>").description("Look up whether a sent message was delivered")).action(
        guarded(async (messageId, opts) => {
            const result = await api.getMessageStatus(messageId, opts.oaId);
            show(result, () => {
                const s = result.data || result;
                info(`Status: ${s.status || JSON.stringify(s)}`);
            });
        }),
    );

    // ── Followers ───────────────────────────────────────────────────

    const follower = oa.command("follower").description("Look up and edit OA followers");

    forOA(follower.command("info <user-id>").description("Show one follower")).action(
        guarded(async (userId, opts) => {
            const result = await api.getFollowerInfo(userId, opts.oaId);
            show(result, () => {
                const f = result.data || result;
                info(`Name: ${f.display_name || orNA(f.name)}`);
                if (f.user_id) info(`User ID: ${f.user_id}`);
                if (f.user_id_by_app) info(`App User ID: ${f.user_id_by_app}`);
            });
        }),
    );

    forOA(paged(follower.command("list").description("Page through the follower list"), "count", "50")).action(
        guarded(async (opts) => {
            const result = await api.getFollowers(Number(opts.offset), Number(opts.count), opts.oaId);
            show(result, () => {
                const page = result.data || result;
                const people = page.users || page.followers || [];
                info(`Followers: ${page.total || people.length}`);
                listRows(people, (u) => `${u.user_id}: ${orNA(u.display_name)}`);
            });
        }),
    );

    jsonCommand(
        follower,
        "update <user-id> <updates-json>",
        'Change stored follower fields; updates-json looks like \'{"name":"...","phone":"..."}\'',
        api.updateFollowerInfo,
        "Follower info updated",
    );

    // ── Tags ────────────────────────────────────────────────────────

    const tag = oa.command("tag").description("Label followers with OA tags");

    forOA(tag.command("list").description("Show every tag and how many followers carry it")).action(
        guarded(async (opts) => {
            const result = await api.getTags(opts.oaId);
            show(result, () => {
                const all = result.data?.tags || result.tags || [];
                info(`Tags (${all.length}):`);
                listRows(all, (t) => `${t.name} (${t.count || 0} followers)`);
            });
        }),
    );

    forOA(tag.command("assign <user-id> <tag-name>").description("Put a tag on a follower")).action(
        guarded(async (userId, tagName, opts) => {
            show(await api.assignTag(userId, tagName, opts.oaId), `Tag "${tagName}" assigned`);
        }),
    );

    forOA(tag.command("remove <tag-name>").description("Delete a tag from the OA")).action(
        guarded(async (tagName, opts) => {
            show(await api.removeTag(tagName, opts.oaId), `Tag "${tagName}" removed`);
        }),
    );

    forOA(tag.command("untag <user-id> <tag-name>").description("Take a tag off one follower")).action(
        guarded(async (userId, tagName, opts) => {
            show(await api.removeFollowerFromTag(userId, tagName, opts.oaId), `Removed "${tagName}" from user`);
        }),
    );

    // ── Uploads ─────────────────────────────────────────────────────

    const upload = oa.command("upload").description("Upload media so it can be sent later");

    /** Upload command printing the id/token the API hands back and how to send it. */
    const uploadCommand = (spec, about, call, pick, missing, doneLabel, sendHint) =>
        forOA(upload.command(spec).description(about)).action(
            guarded(async (filePath, opts) => {
                const result = await call(absolutePath(filePath), opts.oaId);
                show(result, () => {
                    const handle = pick(result);
                    if (!handle) return error(`${missing}: ${JSON.stringify(result)}`);
                    success(`${doneLabel}: ${handle}`);
                    info(`Send it with: ${sendHint(handle)}`);
                });
            }),
        );

    uploadCommand(
        "image <file-path>",
        "Upload a picture; prints the attachment_id to send it with",
        api.uploadImage,
        api.extractAttachmentId,
        "Upload returned no attachment_id",
        "Image uploaded",
        (id) => `naota-zalo oa msg image <user-id> --image-id ${id}`,
    );

    uploadCommand(
        "file <file-path>",
        "Upload a document; prints the token to send it with",
        api.uploadFile,
        api.extractUploadToken,
        "Upload returned no file token",
        "File uploaded",
        (token) => `naota-zalo oa msg file <user-id> ${token}`,
    );

    // ── Conversations ───────────────────────────────────────────────

    const conv = oa.command("conv").description("Read OA chat threads");

    /** Count of a message/thread array, or a pointer to --json when the shape differs. */
    const countOf = (rows) => (Array.isArray(rows) ? rows.length : "see JSON");

    forOA(paged(conv.command("recent").description("Show the latest chat threads"), "count", "10")).action(
        guarded(async (opts) => {
            const result = await api.getRecentChat(Number(opts.offset), Number(opts.count), opts.oaId);
            show(result, () => info(`Recent conversations: ${countOf(result.data || [])}`));
        }),
    );

    forOA(
        paged(
            conv.command("history <user-id>").description("Show messages exchanged with one follower"),
            "count",
            "10",
        ),
    ).action(
        guarded(async (userId, opts) => {
            const result = await api.getConversation(userId, Number(opts.offset), Number(opts.count), opts.oaId);
            show(result, () => info(`Messages: ${countOf(result.data || [])}`));
        }),
    );

    // ── Menu, articles, store ───────────────────────────────────────

    jsonCommand(
        oa,
        "menu <menu-json>",
        "Replace the OA chat menu; menu-json looks like '{\"buttons\":[...]}'",
        api.updateMenu,
        "OA menu updated",
    );

    const article = oa.command("article").description("Write and browse OA articles (broadcasts)");

    jsonCommand(
        article,
        "create <article-json>",
        "Publish a new article from a JSON body",
        api.createArticle,
        "Article created",
    );

    forOA(paged(article.command("list").description("Page through the OA articles"), "limit", "10")).action(
        guarded(async (opts) => {
            const result = await api.getArticleList(Number(opts.offset), Number(opts.limit), opts.oaId);
            show(result, () => {
                const rows = result.data?.articles || [];
                info(`Articles: ${rows.length}`);
                listRows(rows, (a) => `${a.id}: ${orNA(a.title)}`);
            });
        }),
    );

    forOA(article.command("detail <article-id>").description("Show one article")).action(
        guarded(async (articleId, opts) => {
            const result = await api.getArticleDetail(articleId, opts.oaId);
            show(result, () => {
                const a = result.data || result;
                info(`Title: ${orNA(a.title)}`);
                if (a.status) info(`Status: ${a.status}`);
            });
        }),
    );

    const store = oa.command("store").description("Run the OA shop: products, categories and orders");

    jsonCommand(
        store,
        "product-create <product-json>",
        "Add a product to the shop",
        api.createProduct,
        "Product created",
    );

    forOA(paged(store.command("product-list").description("Page through shop products"), "limit", "10")).action(
        guarded(async (opts) => {
            const result = await api.getProductList(Number(opts.offset), Number(opts.limit), opts.oaId);
            show(result, () => {
                const rows = result.data?.products || [];
                info(`Products: ${rows.length}`);
                listRows(rows, (p) => `${p.id}: ${orNA(p.name)}`);
            });
        }),
    );

    forOA(store.command("product-info <product-id>").description("Show one product")).action(
        guarded(async (productId, opts) => {
            const result = await api.getProductInfo(productId, opts.oaId);
            show(result, () => {
                const p = result.data || result;
                info(`Product: ${orNA(p.name)} — ${orNA(p.price)}`);
            });
        }),
    );

    jsonCommand(
        store,
        "category-create <category-json>",
        "Add a shop category",
        api.createCategory,
        "Category created",
    );

    forOA(store.command("category-list").description("Show the shop categories")).action(
        guarded(async (opts) => {
            const result = await api.getCategoryList(opts.oaId);
            show(result, () => {
                const rows = result.data?.categories || [];
                info(`Categories: ${rows.length}`);
                listRows(rows, (c) => `${c.id}: ${orNA(c.name)}`);
            });
        }),
    );

    jsonCommand(
        store,
        "order-create <order-json>",
        "Place a shop order from a JSON body",
        api.createOrder,
        "Order created",
    );

    // Webhook listener and the guided setup wizard live in their own modules.
    registerOAListenCommand(oa, program);
    registerOAInitCommand(oa, program);
}

/**
 * `oa login`: print (and on a desktop, open) the Zalo consent page, then wait up to two minutes
 * for Zalo to redirect back to a small local HTTP listener carrying the authorization code.
 */
async function startOAuthLogin(opts, asJson) {
    const { createServer } = await import("node:http");
    const onServer = Boolean(opts.callbackHost);
    const redirectUri = `${opts.callbackHost || `http://localhost:${opts.port}`}/callback`;
    const consentUrl = api.getOAuthUrl(opts.appId, redirectUri);

    if (!asJson()) {
        info(
            onServer
                ? "VPS mode — open this URL in your local browser:"
                : "Opening browser for Zalo OA authorization...",
        );
        info(`Auth URL:\n  ${consentUrl}\n`);
    }
    if (!onServer) {
        // A headless server has no browser; there the user copies the link by hand.
        const { openExternal } = await import("../utils/open-external.js");
        openExternal(consentUrl);
    }

    const page = (res, status, html) => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
    };

    // The redirect was handled, one way or the other: stop the two-minute clock with the listener.
    const settle = () => {
        clearTimeout(giveUp);
        listener.close();
    };

    const listener = createServer(async (req, res) => {
        if (!req.url?.startsWith("/callback")) {
            res.writeHead(404);
            res.end();
            return;
        }
        const query = new URL(req.url, `http://localhost:${opts.port}`).searchParams;
        const code = query.get("code");
        const storedAs = query.get("oa_id") || opts.oaId;

        if (!code) {
            const reason = query.get("error_description") || "No authorization code received";
            page(res, 400, `<h2>Login failed</h2><p>${escapeHtml(reason)}</p>`);
            if (!asJson()) error(reason);
            process.exitCode = 1;
            settle();
            return;
        }

        try {
            const grant = await api.exchangeCode(code, opts.appId, opts.secret, redirectUri);
            if (grant.error) throw new Error(tokenProblem("Token error", grant));

            api.saveOACreds(
                {
                    appId: opts.appId,
                    secretKey: opts.secret,
                    accessToken: grant.access_token,
                    refreshToken: grant.refresh_token,
                    expiresIn: grant.expires_in,
                    oaId: storedAs,
                },
                opts.oaId,
            );
            page(res, 200, "<h2>Login successful!</h2><p>You can close this tab and return to the terminal.</p>");
            output({ ok: true, oaId: storedAs, expires_in: grant.expires_in }, asJson(), () => {
                success(`OA logged in successfully (OA ID: ${storedAs})`);
                info(`Token expires in ${lifetimeHours(grant.expires_in)}h — use 'oa refresh' to renew`);
            });
        } catch (problem) {
            page(res, 500, `<h2>Login failed</h2><p>${escapeHtml(problem.message)}</p>`);
            error(problem.message);
            process.exitCode = 1;
        } finally {
            settle();
        }
    });

    // On a server the redirect arrives from outside, so listen on every interface there.
    const host = onServer ? "0.0.0.0" : "127.0.0.1";
    listener.listen(Number(opts.port), host, () => {
        if (!asJson()) info(`Waiting for callback on ${host}:${opts.port}...`);
    });

    const giveUp = setTimeout(() => {
        if (!asJson()) warning("Login timed out (2 min). Try again.");
        listener.close();
        process.exit(1);
    }, LOGIN_WAIT_MS);
}
