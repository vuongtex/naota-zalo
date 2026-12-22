/**
 * Client for the Zalo Official Account (OA) REST API.
 *
 * Talks to openapi.zalo.me directly over HTTP; zca-js is not involved here.
 * Messaging, followers, tags, articles and the store use API v3.0, while a few
 * calls (profile, tag list, chats, uploads) only exist on v2.0.
 *
 * Tokens are kept per OA id in ~/.zalo-agent/oa-credentials.json.
 */

import nodefetch from "node-fetch";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_FILE_BYTES, MAX_IMAGE_BYTES, buildUploadForm } from "../utils/upload-helpers.js";
import { writeFileAtomic } from "../utils/atomic-write.js";

const API_ROOT = "https://openapi.zalo.me";
const v3 = (path) => `${API_ROOT}/v3.0/oa/${path}`;
const v2 = (path) => `${API_ROOT}/v2.0/oa/${path}`;

const OAUTH_ROOT = "https://oauth.zaloapp.com/v4/oa";
const DEFAULT_REDIRECT = "http://localhost:3456/callback";

const STORE_DIR = join(homedir(), ".zalo-agent");
const STORE_FILE = join(STORE_DIR, "oa-credentials.json");

const NOT_CONFIGURED = "OA not configured. Run: naota-zalo oa login --app-id <id> --secret <key>";
const MESSAGE_KINDS = ["cs", "transaction", "promotion"];

// Every request goes through this function. Tests swap it for a fake so no
// traffic leaves the machine; passing nothing restores node-fetch.
let transport = nodefetch;

export function setHttpClient(fn) {
    transport = fn || nodefetch;
}

// ─── Credentials on disk ─────────────────────────────────────────────

function readStore() {
    return fs.existsSync(STORE_FILE) ? JSON.parse(fs.readFileSync(STORE_FILE, "utf8")) : null;
}

/** Merge `data` into the entry for `oaId` (owner-only file permissions). */
export function saveOACreds(data, oaId = "default") {
    if (!fs.existsSync(STORE_DIR)) fs.mkdirSync(STORE_DIR, { recursive: true });
    const store = readStore() ?? {};
    store[oaId] = { ...store[oaId], ...data, updatedAt: new Date().toISOString() };
    writeFileAtomic(STORE_FILE, JSON.stringify(store, null, 2));
}

/** Older entry point that stores only the access token. */
export function saveOAToken(accessToken, oaId = "default") {
    saveOACreds({ accessToken }, oaId);
}

export function loadOACreds(oaId = "default") {
    const store = readStore();
    if (!store) return null;
    return store[oaId] || null;
}

export function loadOAToken(oaId = "default") {
    const entry = loadOACreds(oaId);
    return entry?.accessToken || null;
}

function requireToken(oaId) {
    const token = loadOACreds(oaId)?.accessToken;
    if (!token) throw new Error(NOT_CONFIGURED);
    return token;
}

// ─── OAuth ───────────────────────────────────────────────────────────

/** Link the OA admin opens to grant this app access. */
export function getOAuthUrl(appId, redirectUri = DEFAULT_REDIRECT) {
    const query = new URLSearchParams({ app_id: appId, redirect_uri: redirectUri });
    return `${OAUTH_ROOT}/permission?${query}`;
}

async function postTokenForm(secretKey, fields) {
    const response = await transport(`${OAUTH_ROOT}/access_token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", secret_key: secretKey },
        body: new URLSearchParams(fields),
    });
    return response.json();
}

/** Trade the code from the OAuth redirect for an access/refresh token pair. */
export async function exchangeCode(code, appId, secretKey, redirectUri = DEFAULT_REDIRECT) {
    return postTokenForm(secretKey, {
        code,
        app_id: appId,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
    });
}

/** Get a fresh access token from a refresh token. */
export async function refreshAccessToken(refreshToken, appId, secretKey) {
    return postTokenForm(secretKey, { refresh_token: refreshToken, app_id: appId, grant_type: "refresh_token" });
}

// ─── Request core ────────────────────────────────────────────────────

/**
 * Send one authenticated call. `payload` is JSON-encoded unless `multipart`
 * is set, in which case it is passed through and the HTTP client writes the
 * multipart boundary itself (so no Content-Type is set here).
 */
async function request(url, token, { method = "GET", payload, multipart = false } = {}) {
    const headers = multipart ? { access_token: token } : { access_token: token, "Content-Type": "application/json" };
    const init = { method, headers };
    if (payload) init.body = multipart ? payload : JSON.stringify(payload);

    const response = await transport(url, init);
    const text = await response.text();

    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        // Gateways and the upload service may answer with HTML; show what came back.
        throw new Error(`OA API returned non-JSON response (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }

    const code = parsed.error;
    if (code && code !== 0) {
        throw new Error(`OA API error ${code}: ${parsed.message || JSON.stringify(parsed)}`);
    }
    return parsed;
}

const read = (oaId, url) => request(url, requireToken(oaId));
const write = (oaId, url, payload) => request(url, requireToken(oaId), { method: "POST", payload });

/** Only the three known kinds may appear in the message URL path. */
function messageUrl(kind) {
    if (!MESSAGE_KINDS.includes(kind)) {
        throw new Error(`Invalid message type "${kind}". Must be: ${MESSAGE_KINDS.join(", ")}`);
    }
    return v3(`message/${kind}`);
}

function sendMessage(oaId, userId, kind, message) {
    const token = requireToken(oaId);
    return request(messageUrl(kind), token, {
        method: "POST",
        payload: { recipient: { user_id: userId }, message },
    });
}

const template = (templateType, elements) => ({
    attachment: { type: "template", payload: { template_type: templateType, elements } },
});

// ─── Messaging ───────────────────────────────────────────────────────

/** Plain text. messageType is one of cs | transaction | promotion. */
export async function sendText(userId, text, messageType = "cs", oaId = "default") {
    return sendMessage(oaId, userId, messageType, { text });
}

/** Image by public URL, or by an attachment_id from uploadImage (URL wins). */
export async function sendImage(userId, { imageUrl, imageId }, messageType = "cs", oaId = "default") {
    const token = requireToken(oaId);
    let picture;
    if (imageUrl) picture = { media_type: "image", url: imageUrl };
    else if (imageId) picture = { media_type: "image", attachment_id: imageId };
    else throw new Error("Provide --image-url or --image-id");

    return request(messageUrl(messageType), token, {
        method: "POST",
        payload: { recipient: { user_id: userId }, message: template("media", [picture]) },
    });
}

/** File attachment; `fileId` is the token returned by uploadFile. */
export async function sendFile(userId, fileId, messageType = "cs", oaId = "default") {
    if (!fileId) {
        throw new Error("Missing file token. Upload the file first, or use: oa msg file <user-id> --file <path>");
    }
    return sendMessage(oaId, userId, messageType, { attachment: { type: "file", payload: { token: fileId } } });
}

/** List template; each element looks like { title, subtitle, image_url, default_action }. */
export async function sendList(userId, elements, messageType = "cs", oaId = "default") {
    return sendMessage(oaId, userId, messageType, template("list", elements));
}

export async function getMessageStatus(messageId, oaId = "default") {
    return read(oaId, v3(`message/status?message_id=${messageId}`));
}

// ─── Followers ───────────────────────────────────────────────────────

/** OA profile. Served from v2.0 because the v3.0 docs for it are incomplete. */
export async function getOAProfile(oaId = "default") {
    return read(oaId, v2("getoa"));
}

export async function getFollowerInfo(userId, oaId = "default") {
    return read(oaId, v3(`user/detail?user_id=${userId}`));
}

export async function getFollowers(offset = 0, count = 50, oaId = "default") {
    return read(oaId, v3(`user/getlist?offset=${offset}&count=${count}`));
}

/** Change stored follower fields such as name, phone or address. */
export async function updateFollowerInfo(userId, updates, oaId = "default") {
    return write(oaId, v3("user/update"), { user_id: userId, ...updates });
}

// ─── Tags ────────────────────────────────────────────────────────────

/** All tags of the OA (only documented on v2.0). */
export async function getTags(oaId = "default") {
    return read(oaId, v2("tag/gettagsofoa"));
}

export async function assignTag(userId, tagName, oaId = "default") {
    return write(oaId, v3("tag/taguser"), { user_id: userId, tag_name: tagName });
}

/** Delete a tag from the OA. */
export async function removeTag(tagName, oaId = "default") {
    return write(oaId, v3("tag/rmtag"), { tag_name: tagName });
}

/** Untag one follower, keeping the tag itself. */
export async function removeFollowerFromTag(userId, tagName, oaId = "default") {
    return write(oaId, v3("tag/rmfollowerfromtag"), { user_id: userId, tag_name: tagName });
}

// ─── Uploads (v2.0 only, there is no v3.0 upload API) ────────────────

async function upload(oaId, kind, filePath, limits) {
    const token = requireToken(oaId);
    const form = buildUploadForm(filePath, limits);
    return request(v2(`upload/${kind}`), token, { method: "POST", payload: form, multipart: true });
}

/** Upload an image; the response carries an attachment_id for sendImage. */
export async function uploadImage(filePath, oaId = "default") {
    return upload(oaId, "image", filePath, { maxBytes: MAX_IMAGE_BYTES, label: "Image" });
}

/** Upload a document; the response carries a token for sendFile. */
export async function uploadFile(filePath, oaId = "default") {
    return upload(oaId, "file", filePath, { maxBytes: MAX_FILE_BYTES, label: "File" });
}

/** The file token of an upload/file response, nested under data or at the top. */
export function extractUploadToken(result) {
    return result?.data?.token || result?.token || null;
}

/** The attachment_id of an upload/image response, nested under data or at the top. */
export function extractAttachmentId(result) {
    return result?.data?.attachment_id || result?.attachment_id || null;
}

/**
 * Upload a local file, then message it to the follower.
 *
 * When the second step fails, the thrown error gets a `fileToken` property:
 * the upload already went through, so the caller can retry only the send
 * (typical causes such as a wrong user id, a closed CS window or a rate
 * limit do not need a new upload).
 */
export async function uploadAndSendFile(userId, filePath, messageType = "cs", oaId = "default") {
    const uploaded = await uploadFile(filePath, oaId);
    const fileToken = extractUploadToken(uploaded);
    if (!fileToken) {
        throw new Error(`Upload succeeded but returned no file token: ${JSON.stringify(uploaded)}`);
    }

    try {
        const result = await sendFile(userId, fileToken, messageType, oaId);
        return { upload: uploaded, fileToken, result };
    } catch (err) {
        err.fileToken = fileToken;
        throw err;
    }
}

// ─── Conversations (v2.0) ────────────────────────────────────────────

export async function getRecentChat(offset = 0, count = 10, oaId = "default") {
    return read(oaId, v2(`listrecentchat?offset=${offset}&count=${count}`));
}

export async function getConversation(userId, offset = 0, count = 10, oaId = "default") {
    return read(oaId, v2(`conversation?user_id=${userId}&offset=${offset}&count=${count}`));
}

// ─── Menu, articles, store ───────────────────────────────────────────

export async function updateMenu(menuData, oaId = "default") {
    return write(oaId, v3("menu"), menuData);
}

/** Publish a broadcast article. */
export async function createArticle(articleData, oaId = "default") {
    return write(oaId, v3("article/create"), articleData);
}

export async function getArticleList(offset = 0, limit = 10, oaId = "default") {
    return read(oaId, v3(`article/getlist?offset=${offset}&limit=${limit}`));
}

export async function getArticleDetail(articleId, oaId = "default") {
    return read(oaId, v3(`article/getdetail?id=${articleId}`));
}

export async function createProduct(productData, oaId = "default") {
    return write(oaId, v3("store/product/create"), productData);
}

export async function getProductList(offset = 0, limit = 10, oaId = "default") {
    return read(oaId, v3(`store/product/getproductofoa?offset=${offset}&limit=${limit}`));
}

export async function getProductInfo(productId, oaId = "default") {
    return read(oaId, v3(`store/product/getproduct?id=${productId}`));
}

export async function createCategory(categoryData, oaId = "default") {
    return write(oaId, v3("store/category/create"), categoryData);
}

export async function getCategoryList(oaId = "default") {
    return read(oaId, v3("store/category/getcategoryofoa"));
}

export async function createOrder(orderData, oaId = "default") {
    return write(oaId, v3("store/order/create"), orderData);
}
