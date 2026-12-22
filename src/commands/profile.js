/**
 * `profile` command group: the signed-in account's own card (name, birthday, gender, bio),
 * its avatar gallery, and the privacy switches Zalo exposes through getSettings/updateSettings.
 */

import { resolve } from "path";
import { getApi } from "../core/zalo-client.js";
import { success, error, info, output } from "../utils/output.js";
import { intOption } from "../utils/int-option.js";

const OFF_ON = { 0: "disabled", 1: "enabled" };
const HIDE_SHOW = { 0: "hidden", 1: "visible" };

/**
 * CLI slug -> [Zalo settings field, printed label, allowed numeric values with their meaning].
 * Insertion order is the order `profile settings` prints them in.
 */
const PRIVACY = new Map([
    ["online-status", ["show_online_status", "Show online status", HIDE_SHOW]],
    ["seen-status", ["display_seen_status", "Display seen status", HIDE_SHOW]],
    [
        "birthday",
        ["view_birthday", "Birthday visibility", { 0: "hidden", 1: "full (day/month/year)", 2: "partial (day/month)" }],
    ],
    ["receive-msg", ["receive_message", "Receive messages from", { 1: "everyone", 2: "friends only" }]],
    [
        "accept-call",
        ["accept_stranger_call", "Accept calls from", { 2: "friends only", 3: "everyone", 4: "friends + contacted" }],
    ],
    ["add-by-phone", ["add_friend_via_phone", "Find by phone number", OFF_ON]],
    ["add-by-qr", ["add_friend_via_qr", "Find by QR code", OFF_ON]],
    ["add-by-group", ["add_friend_via_group", "Find via group", OFF_ON]],
    ["recommend", ["display_on_recommend_friend", "Show in friend recommendations", OFF_ON]],
]);

function genderWord(code) {
    if (code === 0) return "Male";
    if (code === 1) return "Female";
    return "?";
}

/** Zalo hands back "DD/MM/YYYY" but updateProfile wants "YYYY-MM-DD"; anything unexpected falls back to 2000-01-01. */
function isoBirthday(sdob) {
    const bits = sdob ? sdob.split("/") : [];
    if (bits.length !== 3) return "2000-01-01";
    const [day, month, year] = bits;
    return `${year}-${month}-${day}`;
}

/** Some settings come back as booleans; the CLI always speaks 0/1. */
const asNumber = (v) => (typeof v === "boolean" ? Number(v) : v);

/**
 * Builds a commander action that runs `body` and reports any thrown error.
 * `failText` prefixes the message ("<failText>: <reason>"); null prints the reason alone.
 */
function guarded(failText, body) {
    return async (...args) => {
        try {
            await body(...args);
        } catch (e) {
            error(failText ? `${failText}: ${e.message}` : e.message);
        }
    };
}

export function registerProfileCommands(program) {
    const asJson = () => program.opts().json;
    const profile = program
        .command("profile")
        .description("Read and change your own Zalo profile, avatars and privacy");

    profile
        .command("me")
        .description("Print the signed-in account's profile")
        .action(
            guarded(null, async () => {
                const account = await getApi().fetchAccountInfo();
                const me = account?.profile || {};
                output(account, asJson(), () => {
                    const rows = [
                        ["Name", me.displayName || me.zaloName || "?"],
                        ["User ID", me.userId || "?"],
                        ["Phone", me.phoneNumber || "?"],
                        ["Gender", genderWord(me.gender)],
                        ["DOB", me.sdob || "?"],
                        ["Status", me.status || "(none)"],
                        ["Avatar", me.avatar || "?"],
                    ];
                    for (const [label, value] of rows) info(`${label}: ${value}`);
                });
            }),
        );

    profile
        .command("avatar <imagePath>")
        .description("Upload an image file as the new profile picture")
        .action(
            guarded("Avatar update failed", async (imagePath) => {
                const reply = await getApi().changeAccountAvatar(resolve(imagePath));
                output(reply, asJson(), () => success("Avatar updated"));
            }),
        );

    profile
        .command("bio [text]")
        .description("Without text, print the bio; with text, set it")
        .action(
            guarded("Bio update failed", async (text) => {
                const api = getApi();
                if (text === undefined) {
                    const account = await api.fetchAccountInfo();
                    const bio = account?.profile?.status || "(empty)";
                    output({ bio }, asJson(), () => info(`Bio: ${bio}`));
                    return;
                }
                await api.updateProfileBio(text);
                // Read it back: Zalo sometimes keeps serving the old value for a while.
                const after = (await api.fetchAccountInfo())?.profile?.status || "";
                if (after === text) {
                    output({ bio: after }, asJson(), () => success(`Bio updated to: "${text}"`));
                    return;
                }
                output({ bio: after, requested: text }, asJson(), () => {
                    success(`Bio update request sent: "${text}"`);
                    info(
                        "Note: Zalo may take time to reflect changes, or bio may not be supported for your account type.",
                    );
                });
            }),
        );

    profile
        .command("update")
        .description("Change display name, birthday and/or gender")
        .option("-n, --name <name>", "New display name")
        .option("-d, --dob <YYYY-MM-DD>", "New birthday")
        .option("-g, --gender <0|1>", "New gender (0 male, 1 female)")
        .action(
            guarded("Profile update failed", async ({ name, dob, gender }) => {
                if (!name && !dob && !gender) {
                    error("Provide at least one: --name, --dob, or --gender");
                    return;
                }
                // updateProfile needs all three fields, so unchanged ones are copied from the live profile.
                const now = (await getApi().fetchAccountInfo())?.profile || {};
                const fields = {
                    name: name || now.displayName || now.zaloName,
                    dob: dob || isoBirthday(now.sdob),
                    gender: gender === undefined ? (now.gender ?? 0) : Number(gender),
                };
                const reply = await getApi().updateProfile({ profile: fields });
                output(reply, asJson(), () => success("Profile updated"));
            }),
        );

    profile
        .command("settings")
        .description("Print every privacy switch and its current value")
        .action(
            guarded(null, async () => {
                const current = await getApi().getSettings();
                output(current, asJson(), () => {
                    info("Privacy settings:");
                    console.log();
                    PRIVACY.forEach(([field, label, meanings], slug) => {
                        const v = asNumber(current[field]);
                        console.log(`  ${label.padEnd(30)} ${meanings[v] || String(v)}  (${slug}=${v})`);
                    });
                    console.log();
                    info("Update: naota-zalo profile set <setting> <value>");
                    info("Example: naota-zalo profile set online-status 0");
                });
            }),
        );

    profile
        .command("avatars")
        .description("List pictures in your avatar gallery")
        .option("-c, --count <n>", "How many per page", intOption, 50)
        .option("-p, --page <n>", "Which page", intOption, 1)
        .action(
            guarded("Get avatars failed", async ({ count, page }) => {
                output(await getApi().getAvatarList(count, page), asJson());
            }),
        );

    profile
        .command("full-avatar <friendId>")
        .description("Print the full-resolution avatar link of a user")
        .action(
            guarded("Get full avatar failed", async (friendId) => {
                const reply = await getApi().getFullAvatar(friendId);
                output(reply, asJson(), () => info(`Avatar: ${reply?.avatar || "?"}`));
            }),
        );

    profile
        .command("avatar-url <friendIds...>")
        .description("Look up avatar links for several users at once")
        .action(
            guarded("Get avatar URLs failed", async (friendIds) => {
                output(await getApi().getAvatarUrlProfile(friendIds), asJson());
            }),
        );

    profile
        .command("delete-avatar <photoIds...>")
        .description("Remove pictures from your avatar gallery")
        .action(
            guarded("Delete avatar failed", async (photoIds) => {
                const reply = await getApi().deleteAvatar(photoIds);
                output(reply, asJson(), () => success(`Deleted ${photoIds.length} avatar(s)`));
            }),
        );

    profile
        .command("reuse-avatar <photoId>")
        .description("Make an older gallery picture the current avatar again")
        .action(
            guarded("Reuse avatar failed", async (photoId) => {
                const reply = await getApi().reuseAvatar(photoId);
                output(reply, asJson(), () => success("Avatar reused"));
            }),
        );

    profile
        .command("set <setting> <value>")
        .description("Change one privacy switch (see 'profile settings' for names and values)")
        .action(
            guarded("Setting update failed", async (setting, value) => {
                const entry = PRIVACY.get(setting);
                if (!entry) {
                    error(`Unknown setting: "${setting}". Valid: ${[...PRIVACY.keys()].join(", ")}`);
                    return;
                }
                const [field, label, meanings] = entry;
                const wanted = Number(value);
                if (!(wanted in meanings)) {
                    const choices = Object.keys(meanings).map((k) => `${k}=${meanings[k]}`);
                    error(`Invalid value for ${setting}. Valid: ${choices.join(", ")}`);
                    return;
                }
                const reply = await getApi().updateSettings(field, wanted);
                output(reply, asJson(), () => success(`${label}: ${meanings[wanted]} (${wanted})`));
            }),
        );
}
