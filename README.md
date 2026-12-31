# naota-zalo

Zalo command-line tool and MCP server maintained for [NAOTA](https://github.com/vuongtex/naota).
It signs into a personal Zalo account by QR code, then reads and sends messages, manages groups,
notes, reminders and polls, either from the terminal or through the Model Context Protocol.

> **Unofficial API.** Personal-account features talk to Zalo through
> [zca-js](https://github.com/RFS-ADRENO/zca-js), a reverse-engineered client. Zalo does not
> support this and the account may be restricted or locked. Read [DISCLAIMER.md](DISCLAIMER.md).

## Install

Needs Node.js 20 or newer. Each release is a git tag, installed straight from GitHub (no npm
account, no Git on the machine):

```bash
npm install -g https://codeload.github.com/vuongtex/naota-zalo/tar.gz/refs/tags/v1.9.0
```

Or run once without installing:

```bash
npx -y https://codeload.github.com/vuongtex/naota-zalo/tar.gz/refs/tags/v1.9.0 --help
```

The command is `naota-zalo`. The older name `zalo-agent` is kept as an alias.

## Quick start

```bash
naota-zalo login                                  # prints a QR code; scan it in the Zalo app
naota-zalo conv recent                            # recent conversations
naota-zalo msg send <threadId> "Hello"            # 1:1 chat
naota-zalo msg send <threadId> "Hello" -t 1       # group
naota-zalo --json msg history <threadId> -t 1     # machine-readable output
```

Every command accepts `--json`. Run `naota-zalo <group> --help` for the full list (`msg`,
`friend`, `group`, `conv`, `account`, `profile`, `poll`, `reminder`, `label`, `catalog`,
`listen`, `oa`, `mcp`).

## MCP server

```bash
naota-zalo mcp start                              # stdio, for an MCP client
naota-zalo mcp start --http 3847 --auth <token>   # HTTP, bound to 127.0.0.1
```

Tools: `zalo_get_messages`, `zalo_get_history`, `zalo_search_history`, `zalo_list_threads`,
`zalo_search_threads`, `zalo_view_media`, `zalo_get_group_joins`, `zalo_list_join_requests`,
`zalo_get_labels` (read),
`zalo_mark_read` (write), `zalo_send_message` (sends a message), `zalo_send_file` (sends files),
`zalo_add_reaction` (puts an emoji reaction on a message, or takes it off) and
`zalo_review_join_requests` (approves or rejects people waiting to join a group; needs owner or deputy
rights).

Reactions contacts put on messages reach `zalo_get_messages` as entries with `type: "reaction"`,
`text: null` and a `reaction` object: `name` (heart, like, haha...), `emoji`, `code` (Zalo's own),
`removed` (the contact took it back) and `targetMsgId` / `targetCliMsgId` (the message reacted to).
Reacting needs both ids of the target, so every message now carries `cliMsgId`; the tool looks it up
when the caller passes only `msgId`.

When someone takes a message back while the server is connected, `zalo_get_messages` with `recalls: true` returns an
entry with `type: "undo"`, `text: null` and `undo: { targetMsgId, targetCliMsgId }` (the message taken back). Without
`recalls` nothing changes: a reader that does not know these entries never sees one.

A shared location whose coordinates Zalo sends only in `params` keeps them as
`content: { params: { latitude, longitude } }`, in live messages and in the history.

`zalo_send_file` sends only files placed in `~/.zalo-agent-cli/outbox/`, so a prompt cannot make it
send any other file on the machine. Zalo confirms a file upload (anything but jpg, png, webp, gif)
only over the live connection, which the MCP server holds; without that confirmation the tool fails
after 60 seconds and the file is not sent.

A caption goes out first, as a message of its own, except under a single jpg, png or webp picture. When a send stops
after that, the error starts with "Send aborted halfway" and names each part, for example `Caption: delivered. Files:
not delivered.` Each is `delivered`, `not delivered` or `unknown`. Send again only what was not delivered, and look in
the chat first when a part is unknown.

To tag people under a picture, pass `mentions` to `zalo_send_file`, or `--mention` to `msg send-image`, written as
in `msg send`: `pos:userId:len` into the caption, `-1` for @All. It works in a group, with a caption.
One jpg, png or webp picture carries the tag under itself; with several pictures the caption goes out first, as a
message of its own, with the tag. When nobody can be tagged the files are still sent, and the answer says so
(`tagged: false` and `note`).

The one-shot `msg send-file` command has no live connection of its own, so a file fails at once with
that explanation. `--listen` opens one for the send, but Zalo keeps one Web connection per account:
it disconnects any other session, and a running `mcp start` exits. With an MCP server running, send
files through `zalo_send_file`.

Group joins are recorded with their exact time while the server is connected and kept in
`~/.zalo-agent-cli/group-joins.jsonl`. Zalo's member list has no join date, so members who joined
earlier, or while the server was offline, are not in it.

The three read tools serve messages this server captured itself: live over the connection, plus
Zalo's replay of recent messages each time it connects. There is no API to ask Zalo for a DM's
history later, so a message that arrives while the server is down (a restart, an update, another
Zalo Web session holding the connection) is only seen if that replay brings it back. Each read
result therefore carries `sync`: `complete: false` lists the outages the replay did not cover, and
a caller must not conclude from it that a contact did not reply. Messages recovered by the replay
also go to the live feed, flagged `recovered: true`. History is kept in
`~/.zalo-agent-cli/history.jsonl` (30 days) and the outages in `~/.zalo-agent-cli/sync-state.json`,
so a restart neither wipes history nor goes unnoticed.

For a group, `group history` and `msg history -t 1` can also ask Zalo. Zalo shows only messages sent after this
account signed in here, so the answer is filled from the saved history and carries `complete` and `source`;
`complete: false` means older or missed messages may be missing. `msg history` of a direct chat opens a live
connection of its own, which disconnects a running `mcp start`.

### Live push instead of polling

A consumer on the same machine can be told the moment something lands in the live feed, instead of
calling `zalo_get_messages` on a timer. Start the server with two environment variables:

- `NAOTA_ZALO_PUSH_URL`: where to POST, for example `http://127.0.0.1:7777/zalo/push?conn=<id>`.
  Loopback only (`127.0.0.1`, `localhost`, `::1`); any other host leaves live push off.
- `NAOTA_ZALO_PUSH_TOKEN` (optional): sent as `Authorization: Bearer <token>`.

Each request is a wake-up, never content:
`{ "source": "naota-zalo", "version", "pid", "ts", "events": [...], "cursor", "connected" }`.
`events` holds any of `ready` (the server started and pushes), `messages` (the live feed has
something new: read it with `zalo_get_messages`), `connected` and `disconnected` (the Zalo
connection went up or down). A burst of messages is one request. A request that fails is retried
with a growing pause (1 s up to 30 s) until it is delivered, so a consumer that restarts still gets
the events it missed as one request. Without the variable nothing is sent and polling works as before.

## Where data lives

Sessions and settings stay on your machine under `~/.zalo-agent-cli/` (accounts, credentials,
MCP config, downloaded media, captured message history). Zalo Official Account credentials live in `~/.zalo-agent/`. The
folder names are kept from earlier builds so accounts that are already signed in stay signed in.

Nothing is sent anywhere except Zalo itself, a webhook or proxy you configure, `qr.sepay.vn`
when you ask for a bank-transfer QR image, and the local wake-up of live push when you turn it on
(this machine only, no message content).

## Development

```bash
npm ci
npm test
npm run lint
npm run format:check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

Copyright (c) 2026 Hoang Ngoc Vuong. See [LICENSE](LICENSE).
