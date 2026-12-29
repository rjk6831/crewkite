# 0097. My own programs can stop a landing

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) with a gate of my own

## Context

The rules of a landing cover the change, its review, its checks and what GitHub says. A team has more to ask: a freeze, a ticket that has to exist, a scanner with its own account. A check of the project cannot ask it, because checks run in a sandbox with none of my sign-ins and the change is right there beside them.

## Decision

The rules can name one program for each of three gates: before a push, a merge and a deploy.

- A hook can stop a change and never approve one. Its exit status 0 leads to the next rule, and GitHub is read again after it.
- Any other exit status, no answer in two minutes, or a program that cannot start holds the change.
- It gets a JSON file that describes the change, by path. The commit in it is the one that goes out.
- It runs as me and outside the sandbox. It lies outside my projects and CrewKite's folder, and no other account may write to it.
- The rules hold the SHA-256 fingerprint of the file, read as I save. A file with another one holds every landing at that gate.
- Setting, changing or removing a hook counts as a looser rule. Where changes may merge that takes the window, and a night pass covers the hooks it was given with.
- The way back at night asks the same hooks and says so in the file.
- The record names each hook that let a change go on.

## Why

A hook that could approve would be one more way past the rules, and the weakest of them would decide. With hooks that only stop, a bad one costs a held change.

I looked at hooks in the repository, as Git and most build tools have them. A change could then edit its own gate. I also looked at a web address in place of a program. It needs a secret and an answer from outside in the middle of a merge, and a program can call an address by itself.

A command line with arguments would need a shell or a parser. A path is enough, since the program can be a script.

## Consequences

- The fingerprint covers the one file. What it reads or starts can change unseen.
- An update of the program holds every landing until I save the rules again.
- A merge hook that is wrong about a way back leaves the base red for the night.
- A hook is a program with my rights. It is as safe as what I wrote.
