# 0103. The record goes to the organization's log

- Status: Proposed
- Date: 2026-12-26
- Extends: [ADR 0102](0102-an-organization-signs-the-loosest-rules.md) and [ADR 0096](0096-each-line-of-the-record-carries-the-one-before-it.md)

## Context

The record of a landing is in a database on the computer where it happened. A security team can't look at every computer, and the account that lands changes can also write that database. A company wants the evidence in the place where it already keeps its logs, soon enough that nobody on the computer can rewrite it first.

## Decision

The rules an organization signed can name one address. CrewKite posts every new line of the landing record there as JSON, in the order it was written. It remembers the last line that was received, and that mark moves only when the address answers with success. So a line goes out until it arrives, across outages and restarts, and can arrive twice.

A line goes out exactly as it is in the record, with its own fingerprint and the one before it. Whoever holds the log can check each line and see a gap.

With `required` a merge waits until everything written so far has arrived. Without it the log never holds a change.

Only signed rules can name the address. There is no setting for it, and the person sees the host in the landing settings.

## Why

I send the record, and no second format, because its lines already hold who asked, what ran and what let a change merge, and they are chained.

`required` starts at false. A log that is down for an hour would stop every merge of the company, and that has to be a choice.

The webhook in the settings stays apart. It is a person's own, it tells them that something ended, and it gives up after two tries.

I send no key. The rules are a file every account on the computer can read, so a key in it would be no secret. A collector on the computer can hold one.

## Consequences

- The log hears about every project on the computer, a private one too. The settings name the host, and the title of a thread is part of each line.
- The computer's name and the account's name go out with each line. A company needs them to know where a change came from.
- Someone who can write the database can still delete lines that have not arrived yet, or move the mark. The next line that arrives then doesn't fit the last one. With `required`, the lines of a change so far are at the log before CrewKite merges it. The one that says the merge goes out follows right behind.
- Removing a project removes its lines that have not arrived.
- Only landing is logged. Turns, permissions and saved rules are not in the record, so the log doesn't hear of them.
- I tried it against a small server on this computer. No product for logs was tried yet.
