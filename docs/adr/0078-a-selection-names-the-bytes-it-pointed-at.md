# 0078. A selection names the bytes it pointed at

- Status: Proposed
- Date: 2026-12-12

## Context

D2b.5 in the [daily-work slices](../daily-work-slices.md) asks for immutable selections and range retrieval in place of small context bundles. The bundle it meant came from the structured planning path: `conversation/context.ts` packed at most 32 files, 8 KiB per file and 32 KiB in all. [ADR 0036](0036-the-chat-thread-is-the-product-center.md) removed that path, the bundle with it, and the Inspect, Capture and Attach steps that fed it. A provider now reads the scratch copy through its own tools. Local reads through CrewKite's bounded tools, and `read_range` reads any range of any file in the copy.

So the size limits are gone. What went with them is any record of what I pointed at. An `@` mention of a file or folder in the copy reaches the turn as a path. No hash or range is kept, so once the copy changes, nobody can say which bytes I meant, and a reopened thread cannot check them. Attachments from outside the copy are already content-addressed by sha256 under `chat/<task>/files/` ([ADR 0039](0039-attachments-follow-each-client.md)), so the gap is only for source inside the copy.

The slice's acceptance asks for a folder selection past 32 files, a range past 8 KiB, and the exact hashes and order after reopen. None of it can pass without this decision, and the docs do not make it.

## Decision

- A selection is a reference into the scratch copy at the moment I send: the path, the blob oid and mode of the file, an optional line range with the byte range it covers, the sha256 of the selected bytes, and its position in the message. A whole file has no range.
- A folder selection expands to its regular files in path order when I send, under the same ignore, link and skipped-entry rules Changes uses. No count cap applies. A link or skipped entry stays out and the message says how many.
- The controller reads the selected bytes from the copy, hashes them and stores them once in the thread's files folder by hash, the store attachments use. The copy can change afterward and the selection still shows what I pointed at. A reopen checks each stored hash.
- The provider gets the selections as named files and ranges to read, in order, each with its hash. Hosted clients read the stored bytes through the same per-turn folder attachments use. Local gets a read of the stored bytes by hash and range, because `read_range` reads the live copy and would show whatever the copy holds now. Nothing is inlined past the prompt limits that already apply, and the packet names what it left out the way it does for earlier files.
- A selection grants no read outside the copy and the thread's files folder, and no command. Native selection stays in desktop main and read authority in the controller, as D2b.5 requires.
- `SendChatMessage`, the queued message and the stored user message gain an optional `selections` list. Messages are JSON bodies, so no migration is needed, and a message stored before this reads as having none.

## Why

The hash and the stored bytes are what make a selection immutable. A path alone points at whatever the copy holds now. A hash with no stored bytes can say the file changed, and cannot show what it was.

I ruled out bringing back the capture step and the bundle. ADR 0036 removed them because a provider with tools reads the repository better than a fixed packet does, and that still holds. A selection is me pointing at source. It is no replacement for the provider's own reads.

I ruled out caps on file count or range size. The old caps existed because the bundle went inline into one prompt. Stored bytes cost disk, so a selection checks free space before it stores anything, the way a scratch copy does. Prompt size stays bounded by the packet's own limits.

I ruled out hashing selections as Git blobs only. The oid names the whole file, and a range needs its own hash. I keep both: the oid ties the selection to the copy's file, and the sha256 names the selected bytes the way attachments are named.

## Consequences

- A large folder selection stores many bytes, once per distinct file. Deleting the thread removes them with its files folder.
- The files folder has no free-space check today. Attachments copy with none, so the check is new work for this record, and attachments should get it too.
- The composer needs a range picker and a folder expansion summary in `thread/composer.tsx`, and the CLI needs a way to pass a range. Both are new work.
- The packet and each adapter need a selection section. Local needs a read of stored bytes beside `read_range`, which reads the live copy.
- The D2b.5 acceptance lines for folder selection, ranges and hashes after reopen stay open until this record is accepted and built. The contract change goes through the integration owner.
- If I decide a path mention is enough, this record moves to Rejected, and D2b.5 marks those acceptance lines as replaced by ADR 0036 with the reason above.
