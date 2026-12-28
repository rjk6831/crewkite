# 0096. Each line of the record carries the one before it

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) for the record of a landing

## Context

A change that merged at night is read in the morning, or by someone who asks weeks later why it is there. The record had the steps in words. It did not say which models wrote the change or what had allowed the merge, and it lies in a database that any program of mine can write.

## Decision

The record keeps the evidence of each change, and it shows when it was altered.

- A line can hold named facts next to its words: the request, the rules, my yes, the base, the models, the review, the commit, the checks, their sandbox, the pull request, the merge and the deploy. They come from the controller's own records and from GitHub's answers. Nothing a model said is a fact.
- The request is a count and a fingerprint of the messages. The text stays in the thread and goes when I delete it.
- Each line holds a SHA-256 fingerprint of itself and the fingerprint of the line before it in the project.
- A pull request that a landing opens names the newest line. So does the one that takes a merge back at night.
- Check the record reads the chain again and compares the last ten pull requests with it. It runs when I ask.

## Why

A chain by itself stops nobody who can write the database. They can compute it again from the first line. The pull request puts one fingerprint where another sign-in is needed, and GitHub marks an edited text.

I looked at signing each line with a key. On this computer any program that runs as me can ask for the key or use it, so a signature would prove no more than the chain does. A key in hardware would prove that this computer signed, and Windows and Linux offer no one way to it.

I also looked at writing the evidence into the commit. It would stay with the code for good, and a merge that squashes drops it.

## Consequences

- The first line that does not fit is named. What was changed after it is not.
- Lines after the newest pull request can be cut off unseen until the next one opens.
- The text of a pull request shows a fingerprint that means nothing to most readers.
- Lines from before this version have no fingerprint and are counted apart.
- Removing a project removes its record.
