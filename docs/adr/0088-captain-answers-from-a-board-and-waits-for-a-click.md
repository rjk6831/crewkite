# 0088. Captain answers from a board and waits for a click

- Status: Proposed
- Date: 2026-12-25
- Builds on: [ADR 0002](0002-authority-in-deterministic-code.md), [ADR 0084](0084-a-thread-keeps-the-account-it-has-used.md)

## Context

An orchestrator reports on its own plan. With several projects running I still open each thread to learn what waits on me, what stopped and what I could start next. I want one place that shows all of it and that I can ask. That place reads across projects, which no thread may do ([ADR 0044](0044-thread-tools-over-one-controller-owned-mcp-server.md)), so it needs rules of its own.

## Decision

- Captain is off until I turn it on, and I cannot turn it on before I pick its provider and model. While it is off nothing in the rail or the palette names it.
- The board is a read of the controller's own records: each thread that has run, where it stands in one line, its plan's progress and a limit's reset. No model takes part, so it costs no usage.
- A question runs one read-only turn on the model I picked, in an empty folder. CrewKite gives it no tools, MCP servers or subagents, spends no credits on it and denies any permission it asks for. It reads a brief of at most 48 KiB: the board, the newest message and reply of each thread in quotes with secrets redacted, what each provider has left, and the newest part of the conversation. The quietest threads lose their quotes first, and the brief says so.
- An answer can hold up to five suggestions: a message to a thread, a new thread or a thread to open. Each one waits for my click. A message goes through the path the thread's own box uses, so that thread's permissions, account and queue apply. A new thread opens with the text in the box, and I send it. CrewKite refuses a message once when the thread has a newer one than Captain read.
- Captain cannot answer a permission, run a plan, accept, push, merge or change a setting.
- Captain stops taking questions when its provider has 10% left, or the share I set. A reading that is unknown or older than its window's reset never stops it. At a limit it shows the reset and waits. It never tries another provider or another account.
- I can leave a project out. Its name and its threads then reach neither the board nor the brief. A past question that covered it stays on the page and is not sent again while the project is off.

## Why

The board answers most of what I open threads for, and it answers with no provider connected. The model adds the reading: what to do first and what the next message should say.

I ruled out letting Captain act on its own. Thread text is input I do not control, and a reply can carry an instruction planted in a file. With a click between the answer and the thread, planted text can change what Captain says or suggests, and nothing runs from it until I have read it.

I ruled out giving it the thread tools. They would let one turn read every transcript in every project, and the size of a question would depend on what the model chose to open.

A fixed provider keeps the cost where I put it. A Captain that moved at a limit would spend the allowance I left for threads.

## Consequences

- Each question sends quotes from several projects to one provider. The page names that provider before I ask, and each answer shows how much was sent.
- A project I add is read until I leave it out, so a private project needs that step.
- Captain runs on the first account of its provider. A second account cannot be picked for it.
- Its turns belong to no thread. Analytics, forecasts and usage stops do not count them. The usage they spend still shows in the provider's own reading, which CrewKite asks for after each answer.
- A question covers every project that is on. Turning one off, or removing it, therefore makes Captain forget each exchange since it was last on, including what was said about other projects. The page marks those, and turning the project on again brings them back.
- Deleting a thread does not change what Captain already said about it, and a later question can send that again. Clear deletes the whole conversation, which otherwise keeps the newest 50 questions.
- The conversation and the settings add migration 040. The command line can carry the commands and has no view for them yet.
