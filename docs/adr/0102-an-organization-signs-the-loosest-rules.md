# 0102. An organization signs the loosest rules

- Status: Proposed
- Date: 2026-12-26
- Extends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md), with rules above the ones a person saves

## Context

Each person sets their own landing rules. That works for my own projects. In a company, the people who answer for security need to say how far any computer may go, once, and to know that a busy developer or a model with a shell can't loosen it. They also need a file they can review and sign like any other policy.

## Decision

A computer can hold the rules of one organization, in a folder of the system that only an administrator can write. Three files belong together: the rules as JSON, an Ed25519 signature over the exact bytes, and the public key. CrewKite reads them again at each step of a landing.

Each value in the rules is the loosest a person may set. CrewKite works out the rules of a project from both: the person's own, with everything that is looser than the organization's taken back. The result never lets through what the person's rules hold. The paths an organization holds are added to the person's. Its hooks are asked before theirs. A save that goes past a rule is refused and names it.

Once any of the three files is there, all of them have to check out. A missing file, a signature that doesn't fit, a name CrewKite doesn't know, or a file or folder that someone else could change stops every landing on the computer, with the reason in the settings. Switching landing off always works, and the project's checks stay in their sandbox.

The organization gives no yes. Merging still needs the person's own, for the exact rules the two come to, and it has to be given again when those change.

## Why

The key sits next to the rules because the folder is what I trust. The signature adds two things. A file that somebody edited on one computer, or that arrived in half, stops landing there. And whoever installs files can't change the policy unseen: they would have to put their own key beside it, and the record of each landing names the fingerprint of rules the team never signed.

Unknown names stop everything because the other choice is worse. An older CrewKite that skips a rule it doesn't know would run looser than the team believes.

I left commands to check out of the rules. One command doesn't fit every project of a company. A hook or a required check on GitHub does that better.

I thought about fetching the rules from a web address. That needs an answer for a computer that is offline, and it gives whoever holds the address a say. Companies already have a way to put a file on every computer.

## Consequences

- An administrator of the computer can replace the key and the rules. Many developers are one on their own machine. The record then names another fingerprint, which helps only if somebody compares it.
- A person can still merge with `gh`, or run a CrewKite they changed. Branch protection on GitHub is what holds against people.
- An administrator can put back an older version that was signed before. CrewKite doesn't notice, because the files carry no order.
- A wrong file stops landing everywhere it was installed. The team has to try each version on one computer, and to update CrewKite before it uses a new rule.
- One set of rules counts for every project on the computer. There are no rules per project yet.
- Windows has none, because landing is off there.
- The rules cover landing. What a turn may do while a person is there stays with the thread's permissions.
