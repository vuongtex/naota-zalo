/**
 * `friend` command group: the contact book of a personal Zalo account. Covers listing and searching
 * friends, looking people up by phone / id / username, sending and answering friend requests,
 * blocking, nicknames (aliases), close friends and suggestions.
 *
 * NAOTA reads some of these outputs directly (for example the "No Zalo user found" line of
 * `friend find`), so the printed texts are part of the interface.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, info, output } from "../utils/output.js";
import { intOption } from "../utils/int-option.js";

/** First non-empty name field of a Zalo profile-like object, or "?". */
function nameOf(person, extraKeys = []) {
    for (const key of ["displayName", "zaloName", ...extraKeys]) {
        if (person[key]) return person[key];
    }
    return "?";
}

/** Zalo error messages end with the numeric code in brackets, e.g. "... (225)". */
function bracketCode(message) {
    const found = /\((-?\d+)\)/.exec(String(message));
    return found ? Number(found[1]) : null;
}

/** Human explanation for a refused friend request, keyed by Zalo's error code. */
function friendRequestRefusal(code, userId, message) {
    switch (String(code)) {
        case "225":
            return `Already friends with ${userId}. Use "friend list" to verify.`;
        case "215":
            return `User ${userId} may have blocked you or is unreachable.`;
        case "222":
            return `User ${userId} already sent you a friend request. Use "friend accept ${userId}" instead.`;
        case "-1":
            return `Invalid userId "${userId}". Use "friend find <phone>" to get the correct userId first.`;
        default:
            return `Friend request failed (code ${code}): ${message}`;
    }
}

/**
 * Wrap a command body so any thrown error (including "not logged in" from getApi) is printed
 * through `error`. `describeFailure` turns the caught error into the printed line.
 */
function guarded(body, describeFailure = (e) => e.message) {
    return async (...args) => {
        try {
            await body(...args);
        } catch (e) {
            error(describeFailure(e, ...args));
        }
    };
}

/**
 * One-argument commands that call a single API method with the id and confirm with a fixed sentence.
 * Fields: sub-command, argument name, API method, help text, success line, failure prefix.
 */
const ONE_SHOT = [
    {
        name: "accept",
        arg: "userId",
        method: "acceptFriendRequest",
        help: "Accept a pending friend request from this user",
        done: (id) => `Accepted friend request from ${id}`,
        failed: (id) => `Accept friend request failed for ${id}`,
    },
    {
        name: "remove",
        arg: "userId",
        method: "removeFriend",
        help: "Unfriend this user",
        done: (id) => `Removed friend ${id}`,
        failed: (id) => `Remove friend failed for ${id}`,
    },
    {
        name: "block",
        arg: "userId",
        method: "blockUser",
        help: "Block this user",
        done: (id) => `Blocked user ${id}`,
        failed: (id) => `Block user failed for ${id}`,
    },
    {
        name: "unblock",
        arg: "userId",
        method: "unblockUser",
        help: "Lift a block on this user",
        done: (id) => `Unblocked user ${id}`,
        failed: (id) => `Unblock user failed for ${id}`,
    },
    {
        name: "alias-remove",
        arg: "friendId",
        method: "removeFriendAlias",
        help: "Clear the nickname set for a friend",
        done: (id) => `Alias removed for ${id}`,
        failed: () => "Remove alias failed",
    },
    {
        name: "reject",
        arg: "userId",
        method: "rejectFriendRequest",
        help: "Decline a pending friend request from this user",
        done: (id) => `Rejected friend request from ${id}`,
        failed: () => "Reject friend request failed",
    },
    {
        name: "undo-request",
        arg: "userId",
        method: "undoFriendRequest",
        help: "Withdraw a friend request you sent",
        done: (id) => `Friend request to ${id} cancelled`,
        failed: () => "Undo friend request failed",
    },
];

export function registerFriendCommands(program) {
    const group = program.command("friend").description("Friends, contacts and friend requests");
    const asJson = () => program.opts().json;

    group
        .command("list")
        .description("Show every friend with their user id")
        .action(
            guarded(async () => {
                const all = await getApi().getAllFriends();
                output(all, asJson(), () => {
                    const rows = Object.entries(all?.changed_profiles || all || {});
                    info(`${rows.length} friends`);
                    rows.forEach(([uid, person]) => console.log(`  ${uid}  ${nameOf(person)}`));
                });
            }),
        );

    group
        .command("online")
        .description("Show friends who are online right now")
        .action(
            guarded(async () => {
                output(await getApi().getFriendOnlines(), asJson());
            }),
        );

    group
        .command("search <name>")
        .description("Look up friends whose name contains the text; prints the id to message them")
        .action(
            guarded(async (name) => {
                const all = await getApi().getAllFriends();
                const needle = name.toLowerCase();
                const contains = (value) => (value || "").toLowerCase().includes(needle);
                const hits = (Array.isArray(all) ? all : []).filter(
                    (f) => contains(f.displayName) || contains(f.zaloName),
                );
                output(hits, asJson(), () => {
                    if (!hits.length) {
                        error(`No friends matching "${name}". Use "friend list" to see all.`);
                        return;
                    }
                    info(`${hits.length} friend(s) matching "${name}":`);
                    console.log();
                    hits.forEach((f) => console.log(`  ${f.userId}  ${nameOf(f)}`));
                    console.log();
                    info("Use the ID above as thread_id for messaging commands.");
                    info('Example: naota-zalo msg send <thread_id> "Hello"');
                });
            }),
        );

    group
        .command("find <query>")
        .description("Look up a Zalo account from a phone number or user id")
        .action(
            guarded(
                async (query) => {
                    const found = await getApi().findUser(query);
                    // The account may come back flat or wrapped in `data`; no uid in either means nobody.
                    let person = null;
                    if (found?.uid) person = found;
                    else if (found?.data?.uid) person = found.data;
                    if (!person) {
                        error(
                            `No Zalo user found for "${query}". User may not exist, has disabled phone search, or phone is not registered on Zalo.`,
                        );
                        return;
                    }
                    output(found, asJson(), () => {
                        info(`User ID: ${person.uid}`);
                        info(`Name: ${nameOf(person, ["display_name", "zalo_name"])}`);
                    });
                },
                (e) => `Find user failed: ${e.message}`,
            ),
        );

    group
        .command("info <userId>")
        .description("Show a user's profile (name, phone, avatar)")
        .action(
            guarded(async (userId) => {
                const reply = await getApi().getUserInfo(userId);
                output(reply, asJson(), () => {
                    const profile = (reply?.changed_profiles || {})[userId] || {};
                    info(`Name: ${nameOf(profile)}`);
                    info(`Phone: ${profile.phoneNumber || "?"}`);
                    info(`Avatar: ${profile.avatar || "?"}`);
                });
            }),
        );

    group
        .command("add <userId>")
        .description("Ask this user to become your friend")
        .option("-m, --msg <text>", "Greeting sent along with the request", "")
        .action(
            guarded(
                async (userId, opts) => {
                    // zca-js takes the greeting first, then the target id.
                    const sent = await getApi().sendFriendRequest(opts.msg, userId);
                    output(sent, asJson(), () => success(`Friend request sent to ${userId}`));
                },
                (e, userId) => friendRequestRefusal(e.code || bracketCode(e.message), userId, e.message),
            ),
        );

    for (const spec of ONE_SHOT) {
        group
            .command(`${spec.name} <${spec.arg}>`)
            .description(spec.help)
            .action(
                guarded(
                    async (id) => {
                        const reply = await getApi()[spec.method](id);
                        output(reply, asJson(), () => success(spec.done(id)));
                    },
                    (e, id) => `${spec.failed(id)}: ${e.message}`,
                ),
            );
    }

    group
        .command("last-online <userId>")
        .description("Show when this user was last seen online")
        .action(
            guarded(async (userId) => {
                output(await getApi().lastOnline(userId), asJson());
            }),
        );

    group
        .command("find-username <username>")
        .description("Look up a Zalo account from its username")
        .action(
            guarded(
                async (username) => {
                    const person = await getApi().findUserByUsername(username);
                    output(person, asJson(), () => {
                        if (!person) {
                            error(`No user found for username "${username}"`);
                            return;
                        }
                        info(`User ID: ${person.uid || "?"}`);
                        info(`Name: ${nameOf(person)}`);
                    });
                },
                (e) => `Find username failed: ${e.message}`,
            ),
        );

    group
        .command("alias <friendId> <alias>")
        .description("Give a friend a nickname")
        .action(
            guarded(
                async (friendId, alias) => {
                    // zca-js order: the nickname, then whose it is.
                    const reply = await getApi().changeFriendAlias(alias, friendId);
                    output(reply, asJson(), () => success(`Alias set to "${alias}" for ${friendId}`));
                },
                (e) => `Set alias failed: ${e.message}`,
            ),
        );

    group
        .command("alias-list")
        .description("Show the nicknames you have given friends")
        .option("-p, --page <n>", "Which page to fetch", intOption, 1)
        .option("-c, --count <n>", "How many per page", intOption, 100)
        .action(
            guarded(
                async (opts) => {
                    const page = await getApi().getAliasList(opts.count, opts.page);
                    output(page, asJson(), () => {
                        const items = page?.items || [];
                        info(`${items.length} alias(es)`);
                        items.forEach((it) => console.log(`  ${it.userId}  ${it.alias}`));
                    });
                },
                (e) => `Get alias list failed: ${e.message}`,
            ),
        );

    group
        .command("sent-requests")
        .description("Show friend requests you sent that are still pending")
        .action(async () => {
            try {
                const pending = await getApi().getSentFriendRequest();
                output(pending, asJson(), () => {
                    const rows = Object.entries(pending || {});
                    info(`${rows.length} sent request(s)`);
                    rows.forEach(([uid, req]) => console.log(`  ${uid}  ${nameOf(req)}`));
                });
            } catch (e) {
                // Zalo answers code 112 when there is simply nothing pending.
                if (String(e.message).includes("112")) info("No sent friend requests");
                else error(`Get sent requests failed: ${e.message}`);
            }
        });

    group
        .command("request-status <userId>")
        .description("Show whether you and this user are friends or have a pending request")
        .action(
            guarded(
                async (userId) => {
                    const state = await getApi().getFriendRequestStatus(userId);
                    output(state, asJson(), () => {
                        for (const flag of ["is_friend", "is_requested", "is_requesting"]) {
                            info(`${flag}: ${state[flag]}`);
                        }
                    });
                },
                (e) => `Get request status failed: ${e.message}`,
            ),
        );

    group
        .command("close")
        .description("Show your close friends")
        .action(
            guarded(
                async () => {
                    const reply = await getApi().getCloseFriends();
                    output(reply, asJson(), () => {
                        const people = Array.isArray(reply) ? reply : [];
                        info(`${people.length} close friend(s)`);
                        people.forEach((f) => console.log(`  ${f.userId || f.uid || "?"}  ${nameOf(f)}`));
                    });
                },
                (e) => `Get close friends failed: ${e.message}`,
            ),
        );

    group
        .command("recommendations")
        .description("Show suggested friends together with requests you received")
        .action(
            guarded(
                async () => {
                    const reply = await getApi().getFriendRecommendations();
                    output(reply, asJson(), () => {
                        const items = reply?.recommItems || [];
                        info(`${items.length} recommendation(s)`);
                        for (const item of items) {
                            const who = item.dataInfo || {};
                            // recommType 2 marks a request someone sent you; anything else is a suggestion.
                            const kind = who.recommType === 2 ? "[request]" : "[suggest]";
                            console.log(`  ${who.userId}  ${nameOf(who)}  ${kind}`);
                        }
                    });
                },
                (e) => `Get recommendations failed: ${e.message}`,
            ),
        );

    group
        .command("find-phones <phones...>")
        .description("Look up several phone numbers at once")
        .action(
            guarded(
                async (phones) => {
                    const byPhone = await getApi().getMultiUsersByPhones(phones);
                    output(byPhone, asJson(), () => {
                        const rows = Object.entries(byPhone || {});
                        info(`${rows.length} user(s) found`);
                        rows.forEach(([phone, u]) => console.log(`  ${phone}  ${u.uid || "?"}  ${nameOf(u)}`));
                    });
                },
                (e) => `Find by phone failed: ${e.message}`,
            ),
        );
}
