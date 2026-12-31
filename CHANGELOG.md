# Changelog

All notable changes to naota-zalo. Newest first.

## [1.14.0] - 2026-12-31

### Added
- **Tag people under a picture.** `msg send-image` takes `--mention` and `zalo_send_file` takes `mentions`, written as in
  `msg send` (`pos:userId:len`, `-1` for @All). It works in a group, with a caption. With several
  pictures the caption goes out first, as a message of its own, and carries the tag. When nobody can be tagged the
  files are still sent and the answer says so.
- **Messages taken back while the server is listening.** `zalo_get_messages` with `recalls: true` also returns entries of
  type `undo` naming the message that was taken back. Without `recalls` the answer is the same as before.

### Fixed
- A shared location keeps its coordinates when Zalo sends them only in `params`. Only the address used to get through.
- **A send that stops halfway says what arrived.** With a file, or several pictures, the caption goes out first. If the
  files then failed, the error still said "Nothing was sent", so the caption could be sent twice. Now it says for the
  caption and for the files whether each was delivered, was not, or is unknown.

## [1.13.2] - 2026-12-23

### Fixed
- **Reading a group's past messages works again, as far as Zalo allows.** Zalo closed the address behind
  `group history` in 2026, so the command always failed. It now uses the service Zalo's own web app uses.
  - Zalo only shows messages sent after this account signed in here. What Zalo leaves out is filled from the
    messages saved on this machine, pictures included.
  - The answer says where it came from (`source`: `zalo`, `local` or `both`) and carries `complete`. When messages
    may be missing, `complete` is false and `note` says why. With nothing to show it is an error, not an empty list.
  - It never waits more than 25 seconds for Zalo.
- `msg history -t 1` reads the same way. It no longer opens a second connection, which used to disconnect the running
  MCP server. For a direct chat, no answer from Zalo is now reported instead of shown as "0 messages".
- `conv delete` of a group looks up the last message through the same service.
- **`sync.complete` is stricter.** If Zalo says there is nothing older after an outage, but does not bring back messages
  this machine already had from before it, the outage is no longer counted as covered.

### Changed
- Saved messages keep the link of a picture or file (`attachment`), so it can be found after the live entry is gone.
- zca-js is fixed at 2.4.0. Before, each install took whatever version was newest that day.

## [1.13.1] - 2026-12-22

### Fixed
- **Renaming a group renames it.** `group rename` sent the group id and the new name the wrong way round.
- **Deleting a chat deletes it.** `conv delete` called something Zalo's library does not have, so it always failed.
  It now deletes that one chat, up to its newest message known here. When no message of the chat is known, nothing
  is sent and the error says so.
- **Messages no longer get lost when the connection drops twice in a row.** If the socket dropped while the names of
  new groups were being looked up, messages from the outage never reached the live feed although `sync` said it was
  complete. An outage now counts as covered only once its messages are in the feed.
- **Declining the sign-in on the phone ends it at once** with a clear message, as does an expired QR code. It used to
  wait until the time limit.
- `friend alias-list -c 100 -p 2` asked for page and count `null`. The same mistake is fixed in `group blocked`,
  `profile avatars`, `catalog list`, `catalog products` and `msg send-video`. A value that is no number is refused.
- A power cut or full disk while saving can no longer damage the saved accounts and sessions (Official Account too).
- The server starts again with a very large message history (130,000 or more messages in one chat).
- These commands always failed and now work: `conv pinned`, `conv archived`, `conv unread`, `conv mute`,
  `conv unmute`, `friend last-online`, `group join`.
- `account switch` reports a failed save instead of crashing. One empty group in Zalo's answer no longer breaks
  `group list`, `conv recent` or `group invite-boxes`.
- `oa login` ends when the sign-in is done instead of reporting a time-out two minutes later. `oa refresh` keeps the
  old refresh token when Zalo sends no new one. Text from the redirect is escaped on the result page.
- `login --qr-port` is respected. `oa listen` handles an event with an odd name such as `toString`.

### Not working yet
- `msg delete`, `msg forward` and `conv read` still fail: they need message details the commands do not ask for.

## [1.13.0] - 2026-12-22

### Changed
- **The code is now NAOTA's own.** Every module and test was rewritten from scratch. Nothing you use
  changes: the same commands and options, the same MCP tools and inputs, the same messages and JSON,
  and the same `~/.zalo-agent-cli` folder, so you stay signed in after updating.
  - A contract test (`src/contract/`) records the commands, what each one sends to Zalo and prints,
    and every MCP tool schema, and fails if any of it moves.
  - The earlier releases' MIT notice for zalo-agent-cli is kept in `THIRD_PARTY_NOTICES.md`.
- Also includes the 1.12.0 fix (groups joined after start-up get their name), which had no release of its own.

### Fixed
- `oa login` printed nothing and crashed after the 2-minute timeout; it now says "Login timed out" and exits 1.
- Tests no longer write a QR image into the real home folder on Windows.

## [1.12.0] - 2026-11-19

### Fixed
- **A group joined after start-up now has a name.** The thread name cache was built once when `mcp start` began,
  so a group the account joined later (or one whose start-up `getGroupInfo` batch failed) had no name until the
  next restart, and NAOTA listed it under a bare id.
  - A live message from a group the cache does not know waits for one `getGroupInfo` lookup (at most 4 seconds)
    before it enters the live feed, so the consumer reading it already finds the name in `zalo_list_threads`.
    A burst of messages asks once; after a failure the group is not asked again for 10 minutes.
  - Messages recovered after an outage get the same lookup (up to 30 groups, in parallel) before they are fed.
  - Group events that carry the group's name (a rename, this account being added) update the cache.
  - `zalo_list_threads` returns `name: null` instead of the cache's `"?"` placeholder.

## [1.11.0] - 2026-11-13

### Added
- `zalo_send_message` takes an optional `replyToMsgId`: the id of an earlier text message in the same
  thread. The message goes out as a reply to it, so Zalo shows the quoted message above it. Useful
  when a contact sent several messages and only one needs an answer. If the message is unknown, has no
  client id or is not a text message, nothing is sent and the error says why. Without `replyToMsgId`
  the message goes out exactly as before.

## [1.10.0] - 2026-11-11

### Added
- **Live push instead of polling.** With `NAOTA_ZALO_PUSH_URL` set, the MCP server tells the local consumer the moment
  something lands in the live feed, and when the Zalo connection goes up or down, so NAOTA no longer asks every 20
  seconds on accounts where nothing arrives. A burst of messages is one request; a failed request is retried with a
  growing pause (1 s up to 30 s).
- Safety: the URL must point at this machine (`127.0.0.1`, `localhost`, `::1`) and carry no credentials, otherwise
  live push stays off. The request is only a wake-up signal: it never carries message content. Without the variable
  nothing is sent and polling works as before.

## [1.9.1] - 2026-11-08

### Fixed
- Messages that reached the history (`zalo_get_history`) but never the live feed (`zalo_get_messages`), so a chat
  stopped in the inbox while the phone went on. Two paths did that:
  - **A short drop.** Zalo replays recent messages after every connect, and the replay always filled the history,
    but it reached the live feed only for a gap the sync log had recorded, and drops shorter than 5 s are not
    recorded. The socket reconnects within seconds, so most drops were that short. Every reconnect now puts the
    replayed messages from 5 minutes before the drop into the live feed; the buffer skips the ones it already holds.
  - **A message that made the handler throw.** The messages of one frame are emitted in a loop, so an exception in
    the "message" handler dropped every later message of that frame without a trace. The message, reaction and
    group-event handlers are now guarded: an exception costs only its own event and is logged.
- The listener's "error" events are logged (at most one line a minute) instead of ignored: a frame that could not
  be decoded is reported there, and that is a lost message too.
## [1.9.0] - 2026-11-01

First release of naota-zalo for NAOTA: QR sign-in, multi-account, read and send messages and
files, reactions, typing indicator, group notes, reminders, polls, labels, join requests, and an
MCP server (stdio or HTTP) that NAOTA pins by release tag.
