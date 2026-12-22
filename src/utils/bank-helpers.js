/**
 * Vietnamese banks for transfer messages: look a bank up by a short name or
 * by its BIN (the NAPAS bank code), and fetch a ready-made VietQR picture for
 * an account from qr.sepay.vn.
 */

import nodefetch from "node-fetch";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";

/*
 * One row per bank, fields split by "|":
 *   BIN | name shown to people | bank code SePay expects ("" = SePay has none) | short names...
 * Short names are lowercase with no spaces. Row order is the order the
 * exported lookup tables are filled in.
 */
const BANK_ROWS = [
    "970425|ABBank|ABBANK|abbank",
    "970416|ACB|ACB|acb",
    "970405|Agribank|Agribank|agribank",
    "970418|BIDV|BIDV|bidv",
    "970454|BVBank|VietCapitalBank|bvbank",
    "970409|BacA Bank|BacABank|bacabank",
    "970438|BaoViet Bank|BaoVietBank|baoviet",
    "546034|CAKE||cake",
    "970444|CB Bank|CBBank|cbbank",
    "422589|CIMB|CIMB|cimb",
    "970446|Co-op Bank|COOPBANK|coopbank",
    "796500|DBS|DBSBank|dbs",
    "970406|DongA Bank|DongABank|dongabank",
    "970431|Eximbank|Eximbank|eximbank",
    "970408|GPBank|GPBank|gpbank",
    "970437|HDBank|HDBank|hdbank",
    "458761|HSBC|HSBC|hsbc",
    "970442|Hong Leong|HongLeong|hongleong",
    "970456|IBK HCM||ibkhcm",
    "970455|IBK HN||ibkhn",
    "970434|Indovina|IndovinaBank|indovina",
    "668888|KBank||kbank",
    "970452|KienlongBank|KienLongBank|kienlongbank",
    "970463|Kookmin HCM|KookminHCM|kookminhcm",
    "970462|Kookmin HN|KookminHN|kookminhn",
    "970422|MB Bank|MBBank|mbbank|mb",
    "970426|MSB|MSB|msb",
    "970419|NCB|NCB|ncb",
    "970428|Nam A Bank|NamABank|namabank",
    "801011|NongHyup|Nonghyup|nonghyup",
    "970448|OCB|OCB|ocb",
    "970414|OceanBank|Oceanbank|oceanbank",
    "970430|PGBank|PGBank|pgbank",
    "970412|PVcomBank|PVcomBank|pvcombank",
    "970439|Public Bank|PublicBank|publicbank",
    "970429|SCB|SCB|scb",
    "970443|SHB|SHB|shb",
    "970403|Sacombank|Sacombank|sacombank",
    "970400|Saigon Bank|SaigonBank|saigonbank",
    "970440|SeABank|SeABank|seabank",
    "970424|Shinhan|ShinhanBank|shinhan",
    "970410|Standard Chartered|StandardChartered|standardchartered",
    "9704261|TNEX||tnex",
    "970423|TPBank|TPBank|tpbank",
    "970407|Techcombank|Techcombank|techcombank",
    "963388|Timo||timo",
    "546035|UBank||ubank",
    "970458|UOB|UnitedOverseas|uob",
    "970441|VIB|VIB|vib",
    "970432|VPBank|VPBank|vpbank",
    "970421|VRB|VRB|vrb",
    "970427|VietABank|VietABank|vietabank",
    "970433|VietBank|VietBank|vietbank",
    "970436|Vietcombank|Vietcombank|vietcombank|vcb",
    "970415|VietinBank|VietinBank|vietinbank|ctg",
    "970457|Woori|Woori|woori",
];

/** SePay still knows this bank (now LPBank) even though it is not offered by name here. */
const SEPAY_ONLY = { 970449: "LienVietPostBank" };

/** Short bank name (lowercase, no spaces) → BIN. */
export const BANK_NAME_TO_BIN = {};

/** BIN → bank name for people to read. */
export const BIN_TO_DISPLAY = {};

/** BIN → the `bank` value qr.sepay.vn understands. Private. */
const sepayCode = { ...SEPAY_ONLY };

for (const row of BANK_ROWS) {
    const [binText, shown, sepay, ...shortNames] = row.split("|");
    const bin = Number(binText);
    BIN_TO_DISPLAY[bin] = shown;
    if (sepay) sepayCode[bin] = sepay;
    for (const short of shortNames) BANK_NAME_TO_BIN[short] = bin;
}

/**
 * Turn what the user typed (a short name such as "vcb" / "MB Bank", or a BIN
 * written as digits) into a BIN.
 * @param {string} input
 * @returns {number|null} the BIN, or null when the bank is not known
 */
export function resolveBankBin(input) {
    if (!/^\d+$/.test(input)) {
        const key = input.toLowerCase().replace(/[\s_]/g, "");
        return BANK_NAME_TO_BIN[key] || null;
    }
    const asNumber = Number(input);
    return BIN_TO_DISPLAY[asNumber] ? asNumber : null;
}

/**
 * Fetch a VietQR transfer picture from qr.sepay.vn and save it to a fresh
 * temporary folder.
 * @param {number} bin
 * @param {string} accountNumber
 * @param {number|null} amount - left out of the request when null/undefined
 * @param {string|null} content - transfer note (SePay calls it "des", max 50 chars)
 * @param {string} template - compact | print | qronly
 * @returns {Promise<string|null>} path of the saved PNG, or null if anything failed
 */
export async function generateQrTransferImage(bin, accountNumber, amount = null, content = null, template = "compact") {
    const bank = sepayCode[bin];
    if (!bank) return null;

    const query = new URLSearchParams();
    query.set("bank", bank);
    query.set("acc", accountNumber);
    query.set("template", template);
    if (amount !== null && amount !== undefined) query.set("amount", String(amount));
    if (content) query.set("des", content);

    const target = join(mkdtempSync(join(tmpdir(), "qr_transfer_")), "qr.png");
    try {
        const reply = await nodefetch(`https://qr.sepay.vn/img?${query}`, {
            headers: { "User-Agent": "Mozilla/5.0" },
            timeout: 15000,
        });
        if (!reply.ok) return null;
        writeFileSync(target, Buffer.from(await reply.arrayBuffer()));
        return target;
    } catch {
        return null;
    }
}
