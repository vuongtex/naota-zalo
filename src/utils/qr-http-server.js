/**
 * A small throwaway web server that shows the login QR, for machines without
 * a screen (VPS). Routes:
 *   /  and /qr  → HTML page with the QR (or a "please wait" page that reloads)
 *   /qr.png     → the raw PNG, for agents that want to forward the picture
 *   /status     → {"loggedIn": boolean}, polled by the page to show success
 * The caller closes it once login is done.
 */

import http from "http";
import { readFileSync, existsSync } from "fs";
import { info } from "./output.js";

const DEFAULT_PORTS = [18927, 8080, 3000, 9000];

const WAITING_PAGE = [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
    '<meta http-equiv="refresh" content="2">',
    "<title>Waiting for QR...</title></head>",
    '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#101114;color:#f5f5f5;font-family:system-ui,sans-serif">',
    "<p>QR code generating... auto-refreshing in 2s</p></body></html>",
].join("\n");

const PAGE_STYLE = `
html,body{height:100%}
body{margin:0;display:grid;place-items:center;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;
background:radial-gradient(circle at 30% 20%,#14284a,#0a1324 70%)}
.box{width:min(420px,92vw);padding:36px 28px;text-align:center;border-radius:18px;
background:#111c31f0;border:1px solid #3b82f633;box-shadow:0 18px 50px #00000080}
.box h1{margin:8px 0;color:#e5e9f0;font-size:18px;font-weight:600}
.tag{margin:0 0 22px;color:#5b9bf7;font-size:13px}
.code{width:260px;height:260px;border-radius:12px;border:3px solid #3b82f64d}
.note{margin-top:18px;color:#9aa6b8;font-size:14px;line-height:1.5}
.note strong{color:#6aaaf8}
.done{color:#4ade80;font-size:20px;font-weight:700}
[hidden]{display:none!important}`;

/** The QR page; it asks /status every 2 s and swaps to a success message. */
function qrPage(pngBase64) {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Naota Zalo — QR Login</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>${PAGE_STYLE}
</style></head>
<body><main class="box">
<section id="qr-view">
<h1>Naota Zalo</h1>
<p class="tag">QR Code Login</p>
<img class="code" alt="QR Code" src="data:image/png;base64,${pngBase64}">
<p class="note">Open <strong>Zalo app</strong> > <strong>QR Scanner</strong> to scan</p>
</section>
<section id="success-view" hidden>
<h1 class="done">Login Successful!</h1>
<p class="done">You can close this page now.</p>
<p class="note">The CLI is ready to use.</p>
</section>
</main>
<script>
const show = (id, on) => { document.getElementById(id).hidden = !on; };
const timer = setInterval(() => {
  fetch("/status").then((r) => r.json()).then((s) => {
    if (!s.loggedIn) return;
    show("qr-view", false);
    show("success-view", true);
    clearInterval(timer);
  }).catch(() => {});
}, 2000);
</script>
</body></html>`;
}

const send = (res, status, headers, body) => {
    res.writeHead(status, headers);
    res.end(body);
};

/** Ask the Zalo client whether a session is up; any problem counts as "no". */
async function currentLoginState() {
    try {
        const client = await import("../core/zalo-client.js");
        return client.isLoggedIn();
    } catch {
        return false;
    }
}

function makeHandler(qrImagePath) {
    return async (req, res) => {
        const ready = () => existsSync(qrImagePath);
        switch (req.url) {
            case "/":
            case "/qr": {
                const html = ready() ? qrPage(readFileSync(qrImagePath).toString("base64")) : WAITING_PAGE;
                return send(res, 200, { "Content-Type": "text/html" }, html);
            }
            case "/qr.png": {
                if (!ready()) return send(res, 404, { "Content-Type": "text/plain" }, "QR not generated yet");
                const png = readFileSync(qrImagePath);
                return send(
                    res,
                    200,
                    {
                        "Content-Type": "image/png",
                        "Content-Length": png.length,
                        "Cache-Control": "no-cache, no-store",
                    },
                    png,
                );
            }
            case "/status": {
                const loggedIn = await currentLoginState();
                return send(res, 200, { "Content-Type": "application/json" }, JSON.stringify({ loggedIn }));
            }
            default:
                return send(res, 404, undefined, "Not found");
        }
    };
}

/** Tell the user (or, in JSON mode, the calling program) where the QR can be opened. */
function announce(port) {
    if (process.env.ZALO_JSON_MODE === "1") {
        // publicUrl stays null on purpose: looking up the public IP would mean
        // telling a third-party service this machine's address.
        const base = `http://localhost:${port}`;
        const event = {
            event: "qr_server",
            port,
            localUrl: `${base}/qr`,
            imageUrl: `${base}/qr.png`,
            publicUrl: null,
            publicImageUrl: null,
        };
        console.log(JSON.stringify(event));
        return;
    }
    info(`QR available at: http://localhost:${port}/qr`);
    info(`On VPS, open: http://<your-server-ip>:${port}/qr`);
    info(`If firewall blocks, run: sudo ufw allow ${port}/tcp`);
    info(`Or copy QR file: scp user@vps:~/.zalo-agent-cli/qr.png ./qr.png`);
}

/**
 * Start serving the QR picture.
 * @param {string} qrImagePath - the PNG written by displayQR
 * @param {number} port - port to try first, and the one in the returned `url` (default 18927)
 * @param {number[]} tryPorts - ports to bind, in order; a busy or forbidden one is skipped
 * @returns {{ url: string, close: () => void }}
 */
export function startQrServer(qrImagePath, port = 18927, tryPorts = [...new Set([port, ...DEFAULT_PORTS])]) {
    const server = http.createServer(makeHandler(qrImagePath));
    let attempt = 0;
    const bindNext = () => server.listen(tryPorts[attempt], "0.0.0.0");

    server.on("listening", () => announce(server.address().port));
    server.on("error", (err) => {
        if (err.code !== "EADDRINUSE" && err.code !== "EACCES") return;
        const failed = tryPorts[attempt];
        attempt += 1;
        if (attempt >= tryPorts.length) return;
        info(`Port ${failed} unavailable, trying ${tryPorts[attempt]}...`);
        bindNext();
    });

    bindNext();

    const close = () => {
        try {
            server.close();
        } catch {
            /* already closed */
        }
    };
    return { url: `http://localhost:${port}/qr`, close };
}
