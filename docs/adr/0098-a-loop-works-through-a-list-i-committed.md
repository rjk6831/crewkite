# 0098. A loop works through a list I committed

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0058](0058-a-schedule-cannot-be-saved-without-a-budget.md), which kept checklist work switched off

## Context

A loop with one fixed request does the same thing every night. I want to leave a list of work orders in the evening and find each one done or waiting in the morning. ADR 0058 planned for that with a checklist in the project. I kept it switched off, because its reader went line by line and could take a line that nobody sees as an open item. A comment, a code block or an odd indent was enough.

What an item says becomes the request of a run that nobody watches. So the reader has to see what I see.

## Decision

A loop can take its work from a checklist file. Each run does the first open item that no other run holds, and ticks it in its change.

- The file counts as committed at the project's HEAD. An edit on disk gives no work.
- The reader takes headings, text and plain lists. At any other line it refuses the whole file, pauses the loop and names the line.
- The item is text in a fixed request. It sets no permission, path or command.
- A landing holds a change that does more to such a list than tick items.

## Why

A full Markdown parser would read every file. It is a new dependency for the controller, and it would still accept a file with items in places where I do not look, such as a quote or a footnote. A list of work orders needs none of that.

A reader that refuses is small, and I could check it. I compared it with a full parser, micromark 4 with GitHub's extensions, on 2,000,000 random files that it accepted. Both found the same open items in each. An earlier round of that comparison found two lines it read wrong: a heading four spaces deep under other text, and a rule across the page inside a list. The files it refuses cost me one edit.

A run can write to the list, since it has to tick its item. If its change could also add one and land, a run would give the loop its next job. That is why the last rule stands in the landing.

## Consequences

- A list with a code block or a comment does not work. The note on the loop says which line to change.
- Whoever can change the file on my branch gives the loop work, within the permissions of the recipe.
- Nothing checks that a run ticked its item. While its change waits or is accepted, the item is not given out again.
