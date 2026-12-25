# 0090. Refuse at once while nobody is here

- Status: Proposed
- Date: 2026-12-25
- Amends: [ADR 0038](0038-crew-and-flight-modes.md) for a question nobody can answer, and the rule in [Continuity](../continuity.md#restart) that a restart never starts a model by itself

## Context

I want threads and loops to run overnight. Four things ended a night early.

A question held its thread until I answered, however small it was. A controller that died stayed down. After a restart the cut-off work was marked failed and waited for me. The computer slept, or I closed the window and that ended the app.

A person who meets this turns on Allow all and hopes. I did not want waiting to be the reason to give a model more than it needs.

## Decision

A person says until when they are away. Until then the controller refuses every question that the thread's permissions do not cover. It answers at once, tells the model why, and writes the question down for the morning.

- Away only takes answers away. No rule reads it to allow something. A program that turned it on by itself would gain refusals and nothing else.
- The time is at most 24 hours ahead. After it, questions wait again.
- The record is in the controller's database, so a restart keeps it. The record names each question, how often it was asked, and how each thread ended.
- The app holds off the computer's sleep only while a thread runs or a loop is due before the person is back.
- Closing the window hides it. Quit asks first when something runs. A system shutdown never waits for an answer.
- When the controller dies, the app starts it again after 1, 5 and 30 seconds, three times in ten minutes at most.
- Work a restart cut off goes on by itself only while the person is away. It keeps the same provider, model, permissions and limits. It starts once the old process is known to have ended, and no more than three times for each thread.

A restart with the person present works as before. Nothing starts until they say so.

## Why

The other choice was to let a question wait for some minutes and then decide. A wait only makes sense when a person might come, and at three in the morning it costs time on every question. A refusal at once lets the model look for another way while it still has the context.

I also looked at answering yes to a list of harmless questions at night. That is a wider permission under another name. The Permissions policy is the place for it, and it holds by day too.

Going on after a crash repeats a step that a model had begun. The step writes only to the thread's own copy, so a repeat costs usage and cannot reach the project. A reply that crashes CrewKite each time would do so all night, so the count stops at three.

## Consequences

- A thread on Ask each time gets little done at night. The page says so before the person leaves.
- A repeated step spends allowance again. The usage stops and the limits still hold.
- A computer that stays awake uses power.
- Under Allow all most clients still run commands with the person's own rights. This decision does not change that. A sandbox around the clients is separate work.
- Checks that a restart cut off in a thread with no crew do not start again. The thread waits.
- The other clients cannot pass a reason along with a refusal, so their turns open with a line that nobody is here.
