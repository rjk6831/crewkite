# 0072. Writers run the client copy chat runs, and the card can fetch one with no copy on the device

- Status: Proposed
- Date: 2026-12-05

## Context

The OpenAI and Anthropic writer profiles kept exact pins: the digest of one build, looked for on the search path only. For OpenAI that was 0.163.0, for Anthropic 2.1.302. The [ADR 0009 amendment](0009-native-client-trust-profile.md#amendment-2026-10-31) kept those pins when chat moved to a version range, and [ADR 0061](0061-run-the-newest-verified-client-copy.md) kept them again.

On a fresh Mac whose only OpenAI client sat inside the OpenAI desktop app, chat ran that copy, 0.173.0-alpha.4.1, and the card said Coding setup ready No. The copy passed the trust and version checks. The writer only looked somewhere else, for one build. A person with no terminal could chat and could not write.

ADR 0061 also fetches CrewKite's own copy only when a copy is already on the device. A Mac with no OpenAI client got the install step and nothing more, so CrewKite could do nothing for OpenAI until the person used a terminal or installed another app.

A copy the person installed was also held to a looser rule than a fetched one. A fetched copy that failed the Anthropic flag check, or two OpenAI connect-time reads in a row, was removed. A copy on the device that failed the same check kept running, and the card never named it.

## Decision

1. No writer profile keeps an exact pin. The OpenAI single-file and repository writers and both Anthropic single-file writers run the copy chat runs: the newest copy on the device that passes the trust checks and the compatibility checks, else CrewKite's own fetched copy. No version or digest of one build decides it. An OpenAI build below the minimum, 0.133.0, runs chat and no writer.
2. Every copy meets the same compatibility checks. A fetched copy that fails one is removed. A copy the person installed is never changed: CrewKite records its digest, the check and the reason beside its fetch record and runs the next copy. The card names the refused copy and the check, and offers the fetch when no other copy passes. A changed file is a new copy, and Check again checks the refused copies on the device again. A copy that fails a check is skipped for the rest of the run even when its record cannot be written. A controller that may not write CrewKite's state folder, such as the bench, keeps its refusals for the run alone and writes nothing there.
3. The checks cover what each writer relies on. The Anthropic self-test reads the build's help and checks every flag the writer passes, from the same list chat uses, and the writer drops the optional flags a build does not list, as chat does. Its `system/init` frame must report the default permission mode when it names one and no tool beyond the structured output tool. The OpenAI writer reads its settings back on every run before it submits: `config/read`, the configuration requirements, and the sandbox and approval policy `thread/start` reports. The sandbox has to carry only the keys the writer knows, and the thread must name no permission profile. Any other answer ends the run before the model sees the task.
4. Coding setup ready reads Yes when the writer profile can run. Otherwise it gives one short sentence: the copy and the check it failed, why the writers wait, or that they run on macOS on Apple silicon only. The status line above it keeps the full fix.
5. On macOS on Apple silicon with no OpenAI or Anthropic client at all, the card shows a button that fetches CrewKite's own copy, named for the client, beside the install step. Nothing is fetched until the person presses it in the desktop app. The controller refuses the fetch flag from any other caller. The fetch takes the newest published build, with the host, signature, checksum and size bounds ADR 0061 sets. Check again alone fetches nothing on a device with no copy. When a copy that failed its checks is on the device, Check again fetches as ADR 0061 has it. A controller that may not fetch, such as the bench, shows the install step alone.
6. When a fetch ends, the card reads again. A fetch that got no copy adds one sentence that says why. The button goes while the same press would get the same answer: nothing newer published, or a build that failed a check it would fail again. A download that failed its checksum or failed on the way keeps the button, since the next one may pass. Check again forgets how the last fetch ended. On a computer CrewKite fetches no builds for, no press starts a fetch and the card claims none.
7. The writers stay on macOS on Apple silicon until another computer has its own qualification, as [ADR 0013](0013-macos-first-local-optional.md) says.

This changes the writer clause of the ADR 0009 amendment, which kept the exact pins, and two lines of ADR 0061: the one that keeps the writer pins, and the one that fetches for OpenAI and Anthropic only when a copy is already on the device. ADR 0009 stays as accepted.

The one-file Google writer keeps its pins for now. Its tool mapping is keyed to the 1.4.0 digests. A newer agent's permission request shows the tool and its arguments, and only the edit itself shows what an approval of that tool writes. I have no edit turn from a newer agent to read that from.

## Why

The pin kept the writer on the build I qualified by hand. It also put the writer out of reach for anyone whose only copy came with a desktop app, and it brought back the release for every client update that ADR 0061 ended for chat. What keeps a writer inside its scratch copy is what the build answers when CrewKite asks: the flags it lists, the settings it reads back and the sandbox it reports. Those reads run on every build, including builds I have never seen, so they have to refuse what they do not recognize.

A copy the person installed fails a check for the same reasons a fetched copy does. Running it anyway left chat and the writers on a build CrewKite had already caught, with no word on the card. Recording the refusal by digest keeps the person's file untouched and lets an update clear it.

ADR 0061 gave no reason for the copy-present rule beyond not starting a large download unasked. A press on a button that names the fetch is the person asking. A command from the CLI or a script is not that press, so the controller refuses it.

I ruled out a list of qualified writer builds, for the reason ADR 0061 rules out a table of approved digests for chat.

## Consequences

- A writer runs builds I have not qualified by hand. The dated notes under [Writers](../providers.md#writers) name the builds I ran then. A writer read that a build answers differently ends that run before it submits. The card cannot know that before a run, so it reads Yes for a copy that passes the version, trust and compatibility checks.
- The OpenAI single-file profile states its qualification date, 2026-10-16, only on 0.163.0, the build that date covers. On any other build `qualifiedAt` is null.
- Chat's connect-time reads and the Anthropic self-test decide whether a copy runs at all. A writer read that fails does not stop chat. When a writer's thread reports a sandbox or a permission profile CrewKite did not ask for, the task names the setting and the build, and the writers stay off that copy until Check again or until the controller restarts. CrewKite keeps that refusal in memory only, since a restart runs the same reads again. The coding line gives the same sentence.
- I have no recorded reply from an OpenAI build newer than 0.163.0 to the writer's `thread/start`. If such a build names a permission profile there, the strict check stops its writers before any write, and the card says so.
- Refusals of copies on the device live in CrewKite's client folder, newest first, at most 16 per family. Check again clears them. A refused fetched build stays refused.
- Check again carries an optional `fetch` flag. Only the desktop's fetch button sends it.
- A first fetch on a device with no copy downloads a few hundred megabytes on one press. The button names what it does, and the install step stays beside it for a person who wants to install the client themselves.
