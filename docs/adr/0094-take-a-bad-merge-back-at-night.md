# 0094. A night pass lets CrewKite take its own bad merge back

- Status: Proposed
- Date: 2026-12-26
- Builds on: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) and [ADR 0093](0093-one-pass-lets-changes-land-for-one-night.md)

## Context

A landing reads the checks on the base after its merge, and the result of the deploy. When either fails, landing pauses in that project and nothing goes on top. By day I press Undo, read the pull request and merge it. At night the base stays red until morning. Everyone who works on that project in another time zone starts from a broken base.

ADR 0087 kept this in my hands, because an undo is one more merge that nobody reads.

## Decision

A night pass says, for each project, whether CrewKite may take back a merge of its own that broke the base. The box is ticked when I pick a project, and the question that opens the pass says it for each one.

- CrewKite takes back only the merge that the running landing made. It never touches the merge of a person, and it never rewrites history.
- The commit is computed by Git: the base as it is now, without what this merge changed. No model writes it.
- It goes through a pull request. The checks that GitHub requires have to pass there, and the base has to be the one the commit was made on. If either does not hold, the pull request stays open for me.
- The way back has a clock of its own, with the minutes of the landing rules. It does not count as one of the day's merges.
- After the merge it reads the checks on the base again. If a deploy had failed, it starts the same workflow once more on the base without the change.
- It does nothing when every check that is red now was red before the merge.
- The project stays paused after it, whatever came of it. The next change waits for me.

A way back that has begun finishes when I return early. Stop and Pause end it. After a restart it goes on once the app has given the pass back, and otherwise it is held.

## Why

Taking a change out is safer than putting one in. The files go back to what passed the same checks an hour earlier, apart from what merged since. What can go wrong is a base that moved, a conflict or a check that fails for another reason, and each of those stops it.

I looked at a repair in place of the way back. A model would read the failed check, write a fix and land it. That puts new code nobody has read onto a base that is already broken, with the pressure to get it green. The repair can wait for morning when the base is well again.

I also looked at keeping the line moving after a way back. One bad merge can be bad luck. It can also mean that the checks before a merge miss what the ones after it find, and then the next change breaks the base the same way. I want to see the first one before a second.

## Consequences

- A flaky check on the base can take a good change out. It can go in again in the morning.
- Deploying the old code does not undo a change to data. The rules hold the database migrations they know. A project that changes data some other way as it deploys should have the box cleared.
- One night can merge two pull requests for a change that ends up nowhere. Both stay in the history.
- With the box cleared, a break pauses the project and leaves the base red, as it does by day.
