import { test } from "node:test";
import assert from "node:assert/strict";
import { isDownloadableMedia } from "./media-downloader.js";

const SAVED = ["image", "audio", "voice", "video", "gif", "file"];
const NOT_SAVED = ["text", "link", "sticker", undefined];

for (const type of SAVED) {
    test(`isDownloadableMedia: ${type} has an attachment to save`, () => {
        assert.equal(isDownloadableMedia(type), true);
    });
}

for (const type of NOT_SAVED) {
    test(`isDownloadableMedia: ${String(type)} has nothing to save`, () => {
        assert.equal(isDownloadableMedia(type), false);
    });
}
