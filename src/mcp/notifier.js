/**
 * Offline alert for the owner: while no MCP agent is attached, incoming messages of
 * the configured kinds (DMs by default) are collected for one cooldown window and
 * then summarised in a single message posted to a chosen Zalo group.
 */

import { parseDuration } from "./mcp-config.js";

/** Group conversation type in zca-js sendMessage. */
const GROUP_THREAD_TYPE = 1;

/** At most this many messages are quoted in one alert. */
const PREVIEW_LIMIT = 3;

/** Characters of a text message shown in its preview line. */
const TEXT_PREVIEW_CHARS = 50;

const FALLBACK_ICON = "💬";

/** Icon shown before each preview line, keyed by normalized message type. */
const ICONS = {
    text: FALLBACK_ICON,
    image: "📷",
    file: "📎",
    link: "🔗",
    video: "🎬",
    audio: "🎵",
    voice: "🎤",
    gif: "🎞️",
};

/** Vietnamese word for each type in the count summary; types not listed show their own name. */
const KIND_WORDS = { image: "ảnh" };

const kindOf = (message) => message.type || "text";
const kindWord = (kind) => KIND_WORDS[kind] || kind;

/** One "- sender: icon body" line for a message. */
function previewLine(message) {
    const kind = kindOf(message);
    const who = message.senderName || message.senderId;
    const body = kind === "text" ? (message.text || "").slice(0, TEXT_PREVIEW_CHARS) : `[${kindWord(kind)}]`;
    return `- ${who}: ${ICONS[kind] || FALLBACK_ICON} ${body}`;
}

export class ZaloNotifier {
    /**
     * @param {object} api - zca-js API instance (only sendMessage is used)
     * @param {object} config - full MCP config; reads config.notify:
     *   enabled (bool), thread (group id or null), on (thread types, default ["dm"]),
     *   cooldown (batching window, default "5m")
     */
    constructor(api, config) {
        const settings = config.notify || {};
        this._api = api;
        this._enabled = settings.enabled || false;
        this._notifyThread = settings.thread || null;
        this._onTypes = new Set(settings.on || ["dm"]);
        this._cooldownMs = parseDuration(settings.cooldown || "5m");
        this._agentConnected = false;
        this._pending = [];
        this._timer = null;
    }

    /** While an agent is attached, alerts are held back entirely. */
    setAgentConnected(connected) {
        this._agentConnected = connected;
    }

    /**
     * Feed one normalized incoming message. If it qualifies it joins the current batch;
     * the first message of a batch arms the cooldown timer.
     * @param {object} message
     */
    onMessage(message) {
        if (!this._shouldNotify(message)) return;
        this._pending.push(message);
        if (this._timer === null) {
            this._timer = setTimeout(() => this._flush(), this._cooldownMs);
        }
    }

    /** @returns {boolean} whether this message belongs in an alert */
    _shouldNotify(message) {
        const ready = Boolean(this._enabled && this._notifyThread) && !this._agentConnected;
        return ready && this._onTypes.has(message.threadType);
    }

    /** Post the batched summary to the notify group, then start a fresh batch. */
    async _flush() {
        this._timer = null;
        const batch = this._pending;
        if (batch.length === 0) return;

        const lines = batch.slice(0, PREVIEW_LIMIT).map(previewLine);
        const hidden = batch.length - PREVIEW_LIMIT;
        if (hidden > 0) lines.push(`...và ${hidden} tin nhắn khác`);
        const header = `🔔 ${batch.length} tin nhắn mới [${this._buildTypeBreakdown(batch)}] trong ${this._formatWindow()}:`;

        try {
            await this._api.sendMessage([header, ...lines].join("\n"), this._notifyThread, GROUP_THREAD_TYPE);
        } catch (err) {
            console.error("Notifier send failed:", err.message);
        }
        this._pending = [];
    }

    /**
     * Count messages per type, in first-seen order, e.g. "2 text, 1 ảnh".
     * @param {object[]} messages
     * @returns {string}
     */
    _buildTypeBreakdown(messages) {
        const tally = new Map();
        for (const message of messages) {
            const kind = kindOf(message);
            tally.set(kind, (tally.get(kind) || 0) + 1);
        }
        return Array.from(tally, ([kind, n]) => `${n} ${kindWord(kind)}`).join(", ");
    }

    /** Cooldown as words: whole minutes ("5 phút"), or hours once it reaches 60 minutes ("1h"). */
    _formatWindow() {
        const minutes = Math.round(this._cooldownMs / 60000);
        if (minutes < 60) return `${minutes} phút`;
        return `${Math.round(minutes / 60)}h`;
    }

    /** Shutdown: cancel the pending timer and send whatever is waiting right away. */
    destroy() {
        if (this._timer === null) return;
        clearTimeout(this._timer);
        this._flush();
    }
}
