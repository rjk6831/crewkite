# 0107. Use a project's own settings after a yes

- Status: Proposed
- Date: 2026-12-26
- Follows: [ADR 0105](0105-hold-a-release-for-security-and-switch-off-what-is-not-ready.md), which keeps its text because it describes 1.1.2

## Context

In ADR 0105 I switched three things off for 1.1.2 and said I would bring each one back once it was safe. Google and Grok took no turns while the person was away. A project's own `.codex` settings did not count. Google did not start on a project with its own hooks, servers or plugins.

The files behind the last two can start a program with the person's own rights, outside the sandbox. A project can commit such a file, and a model can write one. In 1.1.2 CrewKite had no way to show them and ask.

## Decision

1.1.3 brings all three back, with limits.

- Google and Grok take turns at night under rules of CrewKite. [ADR 0106](0106-start-google-and-grok-under-rules-of-crewkite-at-night.md) covers that part.
- Before OpenAI or Google uses a project's own files, CrewKite lists them, names the sign-in the answer is for and asks.
- Allow once covers that turn.
- Allow for this thread covers this one thread on that sign-in. It ends when the sign-in changes or the person chooses Ask each time again.
- Allow for this project covers the same files on that sign-in in every thread of the project for up to 30 days. It covers new threads and ones where I chose Deny. The question says so before I choose. Signing out or choosing Ask each time again in any of those threads ends the permission sooner.
- A saved answer covers the exact set of files and their contents. A change needs its own answer. Restoring the files can bring an earlier answer back into use until it ends.
- After Deny, OpenAI goes on without the files and Google does not start.
- At night a yes counts for less. OpenAI uses only the settings that stay inside its sandbox. Google's client takes no turn on such a project.

## Why

I could have kept the files off. That is safe, and it breaks every project that needs them. I could also have trusted whatever a project holds, which is the gap I closed in 1.1.2.

A question costs a click and shows what is about to run. I kept the night stricter because nobody is there to read it, and nothing contains a hook or a server yet.

## Consequences

- Somebody has to read the files. A yes given unread lets those programs run with the person's own rights.
- The question covers the files it shows. Code they call can change without a new one.
- Long contents are cut. The question then shows the start and says so. A project with more than 200 such files, 32 KiB of names or 2 MiB of contents cannot use them.
- A project that needs its own servers or Google hooks does without them at night until a sandbox can hold them.
- The notice from 1.1.2 comes down when 1.1.3 is out.

The details are in the amendments to [ADR 0048](0048-restricted-reads-through-a-named-permission-profile.md) for OpenAI and [ADR 0044](0044-thread-tools-over-one-controller-owned-mcp-server.md) for Google.
