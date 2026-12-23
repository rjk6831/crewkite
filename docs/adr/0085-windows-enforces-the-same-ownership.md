# 0085. Windows enforces the same ownership through its own mechanisms

- Status: Proposed
- Date: 2026-12-23
- Amends: [ADR 0013](0013-macos-first-local-optional.md) for the platforms CrewKite can run on once Windows is qualified

## Context

CrewKite's safety rests on four things a Unix system gives me. A client and everything it starts share a process group, so Stop reaches all of it. Files have an owner and a mode, so I can refuse a token or a client another person could change. `O_NOFOLLOW` refuses a link in place of a file. The control socket sits in a folder only its owner can open.

Windows has none of these in that form, and Node hides the difference. It reports owner 0 and mode 0666 for every file, and it leaves `O_NOFOLLOW` undefined, so a flag that includes it opens the link without an error. A port that only fixes what crashes would drop checks silently.

## Decision

One native helper, `crewkite-host.exe`, does what Node cannot. It is a single C file with no dependency beyond Windows. CrewKite refuses to run a client on Windows without it.

- Each client runs in a job object that the helper holds. The helper starts the client suspended, puts it in the job and then lets it run, so nothing starts outside. A process in the job cannot leave it, even one that asks for a session of its own.
- The helper's process ID names the group. The helper leaves only when the job is empty, so an absent helper means an absent group. If the helper or the controller dies, Windows ends the job.
- Windows soon gives the number of an ended process to a new program. A number counts as a group only while the helper or a child of this controller holds it, so Stop and recovery never reach a stranger's program.
- Stop sends a console break first, as SIGTERM does, then ends the job.
- The helper reads a path's owner and access list. A private file is one that only I, the system and the administrators group can open. An entry the helper does not understand counts as shared.
- Files that must not be links are compared with their name after they open. A link, a junction or a swapped file is refused.
- The control socket is a named pipe. Its name has 128 random bits for each controller process and is written in the private home. The client asks the controller to prove it holds the token, bound to that pipe's name, before the token is sent.

macOS and Linux keep the calls they had.

## Why

I looked at a Node addon and a foreign function library. Either would load native code into the controller for a few calls. A separate program keeps a crash outside the controller, and it has to be a separate process to hold a job that outlives a controller bug.

A Unix domain socket exists on Windows, but Node opens a named pipe for every local path. Any person on the computer can list pipe names. If a controller crashed, another person could take its old name and wait for a client. The proof means that client gives nothing away.

## Consequences

- A client that exits and leaves a process behind loses it after one second. On macOS and Linux the same leftover holds the provider until it ends or I stop it.
- When the controller crashes, its running clients end. On macOS and Linux they can run on until recovery finds them.
- Windows Home and Pro treat administrators as able to read everything, as root is on Unix. CrewKite does not defend against them.
- Folder flushes are skipped, since Node has no handle that can do one. File contents are still flushed.
- A folder shared with other people, such as one at the root of a drive, is refused as a CrewKite home.
- The helper is built by the Visual Studio compiler and has to be signed with the app.
- The provider gate still refuses Windows. It opens for each family after that family passes on a real Windows computer with a signed-in client. GitHub's Windows runners prove the mechanics only.
