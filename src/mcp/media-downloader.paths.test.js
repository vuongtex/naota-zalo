// Pins where downloaded media lands and how the files are named, using a stubbed fetch
// (no network) and a throwaway folder.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadMedia, autoDownloadMedia } from "./media-downloader.js";

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

function stubFetch({ status = 200, contentType = null, body = "DATA" } = {}) {
    const calls = [];
    globalThis.fetch = async (url) => {
        calls.push(url);
        return {
            ok: status >= 200 && status < 300,
            status,
            headers: { get: (h) => (h === "content-type" ? contentType : null) },
            arrayBuffer: async () => new TextEncoder().encode(body).buffer,
        };
    };
    return calls;
}

const ts = new Date(2026, 6, 26, 9, 5).getTime();
const stamp = () => {
    const d = new Date(ts);
    return `${d.toISOString().slice(0, 10)}_09-05`;
};

describe("downloadMedia paths", () => {
    it("group media goes under the thread name, file named date_time_sender_last8ofId.ext", async () => {
        const dir = mkdtempSync(join(tmpdir(), "media-"));
        const calls = stubFetch({ contentType: "image/PNG; charset=x" });
        const msg = {
            threadType: "group",
            threadId: "G1",
            senderName: 'An: "B"',
            senderId: "u1",
            id: "1234567890abc",
            timestamp: ts,
            type: "image",
            attachment: { url: "https://x/y.jpg" },
        };
        const r = await downloadMedia(msg, { downloadDir: dir, threadName: "Nhóm/Kho*1" });
        const fileName = `${stamp()}_An_ _B__67890abc.png`;
        assert.deepEqual(r, {
            success: true,
            path: join(dir, "Nhóm_Kho_1", fileName),
            folder: "Nhóm_Kho_1",
            fileName,
            mediaType: "image",
        });
        assert.deepEqual(calls, ["https://x/y.jpg"]);
        assert.equal(readFileSync(r.path, "utf8"), "DATA");
    });

    it("DMs go under DM_<name>; extension from the URL, lowercase jpeg becomes jpg but JPEG stays jpeg", async () => {
        const dir = mkdtempSync(join(tmpdir(), "media-"));
        stubFetch();
        const r = await downloadMedia(
            {
                threadType: "user",
                threadId: "u9",
                senderId: "u9",
                timestamp: ts,
                type: "video",
                attachment: { url: "https://h/a.JPEG?x=1" },
            },
            { downloadDir: dir },
        );
        assert.equal(r.folder, "DM_u9");
        assert.equal(r.fileName, `${stamp()}_u9_noId.jpeg`);
        assert.equal(r.mediaType, "video");
        const low = await downloadMedia(
            { threadType: "user", senderId: "u9", timestamp: ts, attachment: { url: "https://h/a.jpeg" } },
            { downloadDir: dir },
        );
        assert.equal(low.fileName, `${stamp()}_u9_noId.jpg`);
    });

    it("uppercase URL extension other than jpeg is lowercased; fallbacks by type, then bin", async () => {
        const dir = mkdtempSync(join(tmpdir(), "media-"));
        stubFetch({ contentType: "application/octet-stream" });
        const base = { threadType: "user", senderName: "S", timestamp: ts, id: "abc" };
        const a = await downloadMedia(
            { ...base, type: "audio", attachment: { url: "https://h/v.MP3" } },
            { downloadDir: dir, threadName: "Bạn" },
        );
        assert.equal(a.folder, "DM_Bạn");
        assert.equal(a.fileName, `${stamp()}_S_abc.mp3`);
        const v = await downloadMedia(
            { ...base, type: "voice", attachment: { url: "https://h/v" } },
            { downloadDir: dir },
        );
        assert.equal(v.fileName, `${stamp()}_S_abc.mp3`);
        const f = await downloadMedia(
            { ...base, type: "weird", attachment: { url: "https://h/v" } },
            { downloadDir: dir },
        );
        assert.equal(f.fileName, `${stamp()}_S_abc.bin`);
        const n = await downloadMedia({ ...base, attachment: { url: "https://h/v" } }, { downloadDir: dir });
        assert.equal(n.fileName, `${stamp()}_S_abc.bin`);
        assert.equal(n.mediaType, "file");
        const g = await downloadMedia(
            { ...base, type: "gif", attachment: { url: "https://h/v" } },
            { downloadDir: dir },
        );
        assert.equal(g.fileName, `${stamp()}_S_abc.gif`);
    });

    it("missing names fall back to unknown", async () => {
        const dir = mkdtempSync(join(tmpdir(), "media-"));
        stubFetch({ contentType: "audio/x-wav" });
        const r = await downloadMedia(
            { threadType: "group", timestamp: ts, id: "1", attachment: { url: "u" } },
            { downloadDir: dir, threadName: "  " },
        );
        assert.equal(r.folder, "unknown");
        assert.equal(r.fileName, `${stamp()}_unknown_1.wav`);
    });

    it("errors keep their texts", async () => {
        await assert.rejects(downloadMedia({}), { message: "Message has no attachment URL" });
        const dir = mkdtempSync(join(tmpdir(), "media-"));
        stubFetch({ status: 404 });
        await assert.rejects(
            downloadMedia(
                { threadType: "group", threadId: "G", timestamp: ts, attachment: { url: "u" } },
                { downloadDir: dir },
            ),
            { message: "Download failed: HTTP 404" },
        );
    });

    it("autoDownloadMedia saves in the background and records localPath", async () => {
        const dir = mkdtempSync(join(tmpdir(), "media-"));
        stubFetch({ contentType: "video/quicktime" });
        const msg = {
            threadType: "group",
            threadId: "G",
            timestamp: ts,
            id: "x",
            type: "video",
            attachment: { url: "u" },
        };
        assert.equal(autoDownloadMedia(msg, { downloadDir: dir, autoOpen: true }), undefined);
        assert.equal(msg.attachment.localPath, undefined);
        for (let i = 0; i < 50 && !msg.attachment.localPath; i++) await new Promise((r) => setTimeout(r, 5));
        assert.equal(msg.attachment.localPath, join(dir, "G", `${stamp()}_unknown_x.mov`));
        const noUrl = { attachment: {} };
        autoDownloadMedia(noUrl);
        assert.deepEqual(noUrl, { attachment: {} });
    });
});
