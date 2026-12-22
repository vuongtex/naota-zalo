/**
 * OA client: which API version each call lands on, plus upload behaviour.
 *
 * Zalo only accepts uploads on v2.0 and messages on v3.0. Sending an upload to
 * v3.0 is the bug that once broke file attachments, so both sides are pinned.
 *
 * HOME/USERPROFILE point at a scratch folder before the client is imported,
 * because the credentials path is resolved once at load time.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UPLOAD_FILE_URL = "https://openapi.zalo.me/v2.0/oa/upload/file";
const UPLOAD_IMAGE_URL = "https://openapi.zalo.me/v2.0/oa/upload/image";
const CS_MESSAGE_URL = "https://openapi.zalo.me/v3.0/oa/message/cs";

const envBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

let scratch;
let client;
let requests = [];
let queued = [];

/** Fake HTTP client: records the call, answers with the next queued reply. */
function fakeHttp(url, opts) {
    requests.push({ url, opts });
    const { status, body } = queued.shift() ?? { status: 200, body: '{"error":0,"message":"Success"}' };
    return Promise.resolve({ status, text: async () => body });
}

const reply = (payload, status = 200) => queued.push({ status, body: JSON.stringify(payload) });

function makeFile(name, content = "sample bytes") {
    const target = join(scratch, name);
    fs.writeFileSync(target, content);
    return target;
}

before(async () => {
    scratch = fs.mkdtempSync(join(tmpdir(), "oa-client-test-"));
    process.env.HOME = scratch;
    process.env.USERPROFILE = scratch;

    const credsDir = join(scratch, ".zalo-agent");
    fs.mkdirSync(credsDir, { recursive: true });
    fs.writeFileSync(join(credsDir, "oa-credentials.json"), '{"default":{"accessToken":"test-access-token"}}');

    client = await import("./oa-client.js");
    client.setHttpClient(fakeHttp);
});

after(() => {
    client?.setHttpClient(null);
    for (const key of Object.keys(envBackup)) {
        if (envBackup[key] === undefined) delete process.env[key];
        else process.env[key] = envBackup[key];
    }
    fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
    requests = [];
    queued = [];
});

describe("uploadFile", () => {
    it("targets the v2.0 file upload URL", async () => {
        reply({ error: 0, data: { token: "file-token-1" } });
        await client.uploadFile(makeFile("report.pdf"));

        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, UPLOAD_FILE_URL);
        assert.doesNotMatch(requests[0].url, /v3\.0/);
    });

    it("POSTs a FormData body with the token and no JSON content type", async () => {
        reply({ error: 0, data: { token: "file-token-1" } });
        await client.uploadFile(makeFile("report.pdf"));

        const { method, headers, body } = requests[0].opts;
        assert.equal(method, "POST");
        assert.equal(headers.access_token, "test-access-token");
        // The multipart boundary header is the HTTP client's job.
        assert.equal(headers["Content-Type"], undefined);
        assert.ok(body instanceof FormData);
    });

    it("uses the file's own name and an extension-based MIME type", async () => {
        reply({ error: 0, data: { token: "file-token-1" } });
        await client.uploadFile(makeFile("report.pdf"));

        const part = requests[0].opts.body.get("file");
        assert.equal(part.name, "report.pdf");
        assert.equal(part.type, "application/pdf");
    });

    it("stops a file over 5 MB locally", async () => {
        const tooBig = makeFile("big.pdf", "x".repeat(5 * 1024 * 1024 + 1));
        await assert.rejects(() => client.uploadFile(tooBig), /File too large/);
        assert.equal(requests.length, 0);
    });

    it("stops a path that does not exist locally", async () => {
        await assert.rejects(() => client.uploadFile(join(scratch, "absent.pdf")), /File not found/);
        assert.equal(requests.length, 0);
    });
});

describe("uploadImage", () => {
    it("targets the v2.0 image upload URL", async () => {
        reply({ error: 0, data: { attachment_id: "att-1" } });
        await client.uploadImage(makeFile("photo.png"));

        assert.equal(requests[0].url, UPLOAD_IMAGE_URL);
        assert.doesNotMatch(requests[0].url, /v3\.0/);
    });

    it("labels a .png part as image/png", async () => {
        reply({ error: 0, data: { attachment_id: "att-1" } });
        await client.uploadImage(makeFile("photo.png"));

        assert.equal(requests[0].opts.body.get("file").type, "image/png");
    });

    it("stops an image over 1 MB locally", async () => {
        const tooBig = makeFile("big.png", "x".repeat(1024 * 1024 + 1));
        await assert.rejects(() => client.uploadImage(tooBig), /Image too large/);
        assert.equal(requests.length, 0);
    });
});

describe("sendFile", () => {
    it("goes to the v3.0 message URL", async () => {
        await client.sendFile("user-1", "file-token-1");

        assert.equal(requests[0].url, CS_MESSAGE_URL);
        assert.doesNotMatch(requests[0].url, /v2\.0/);
    });

    it("puts the token inside a file attachment", async () => {
        await client.sendFile("user-1", "file-token-1");

        assert.deepEqual(JSON.parse(requests[0].opts.body), {
            recipient: { user_id: "user-1" },
            message: { attachment: { type: "file", payload: { token: "file-token-1" } } },
        });
    });

    it("puts the message type in the path", async () => {
        await client.sendFile("user-1", "file-token-1", "transaction");
        assert.equal(requests[0].url, "https://openapi.zalo.me/v3.0/oa/message/transaction");
    });

    it("rejects a blank token before any request", async () => {
        await assert.rejects(() => client.sendFile("user-1", ""), /Missing file token/);
        assert.equal(requests.length, 0);
    });
});

describe("uploadAndSendFile", () => {
    it("feeds the v2.0 upload token into the v3.0 send", async () => {
        reply({ error: 0, data: { token: "file-token-9" } });
        reply({ error: 0, data: { message_id: "msg-1" } });

        const { fileToken } = await client.uploadAndSendFile("user-1", makeFile("doc.docx"));

        assert.equal(fileToken, "file-token-9");
        assert.deepEqual(
            requests.map((r) => r.url),
            [UPLOAD_FILE_URL, CS_MESSAGE_URL],
        );
        assert.equal(JSON.parse(requests[1].opts.body).message.attachment.payload.token, "file-token-9");
    });

    it("attaches the token to the error when only the send fails", async () => {
        reply({ error: 0, data: { token: "file-token-9" } });
        reply({ error: -32, message: "Rate limit exceeded" });

        let caught;
        try {
            await client.uploadAndSendFile("user-1", makeFile("doc.docx"));
        } catch (e) {
            caught = e;
        }

        assert.ok(caught, "the send failure should reach the caller");
        assert.match(caught.message, /Rate limit exceeded/);
        // Retrying the send must not need another upload.
        assert.equal(caught.fileToken, "file-token-9");
    });

    it("does not try to send when the upload gave no token", async () => {
        reply({ error: 0, data: {} });

        await assert.rejects(
            () => client.uploadAndSendFile("user-1", makeFile("doc.docx")),
            /Upload succeeded but returned no file token/,
        );
        assert.equal(requests.length, 1, "only the upload should have gone out");
    });
});

describe("API failures", () => {
    it("reports status and body when the reply is not JSON", async () => {
        queued.push({ status: 502, body: "<html>Bad Gateway</html>" });

        await assert.rejects(
            () => client.uploadFile(makeFile("report.pdf")),
            /OA API returned non-JSON response \(HTTP 502\): <html>Bad Gateway<\/html>/,
        );
    });

    it("reports the Zalo error code with its message", async () => {
        reply({ error: -201, message: "Data is invalid" });
        await assert.rejects(() => client.uploadFile(makeFile("report.pdf")), /OA API error -201: Data is invalid/);
    });
});

describe("reading upload replies", () => {
    it("finds the file token nested or at the top level", () => {
        assert.equal(client.extractUploadToken({ data: { token: "t1" } }), "t1");
        assert.equal(client.extractUploadToken({ token: "t2" }), "t2");
        assert.equal(client.extractUploadToken({ data: {} }), null);
        assert.equal(client.extractUploadToken(undefined), null);
    });

    it("finds the attachment_id nested or at the top level", () => {
        assert.equal(client.extractAttachmentId({ data: { attachment_id: "a1" } }), "a1");
        assert.equal(client.extractAttachmentId({ attachment_id: "a2" }), "a2");
        assert.equal(client.extractAttachmentId({ data: {} }), null);
        assert.equal(client.extractAttachmentId(undefined), null);
    });
});
