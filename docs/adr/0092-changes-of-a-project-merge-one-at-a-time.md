# 0092. The changes of a project merge one at a time

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) for two changes that land in the same project

## Context

Two threads can finish minutes apart. Each change passed its checks on the main branch as it was before the other one merged. Both can be right alone and wrong together, and Git sees no conflict when they touch different files.

ADR 0087 let the landings of a project race. Each took the moved base in, ran its gates again and tried to be first. With three or four threads at night, the slow ones ran their checks again and again and could use up their 60 minutes doing it.

## Decision

- A project has one line. I give a change its place when the controller records the open pull request. Waiting for the first check would let a later change with a faster answer merge first.
- Only the change in front takes the base in, merges and is watched after the merge. The next one gets its turn when the front one has landed, was held or was stopped.
- On its turn a change takes in what merged ahead of it. The rules, the review and the checks then run again on the result, and GitHub's required checks have to pass on that commit.
- A change in line still repairs its own failed checks on GitHub, and it keeps its place.
- The clock of a landing stands still in line. Its minutes start again with its turn.
- A merge that breaks the base pauses landing in the project, as before. That holds the whole line.
- Three changes in a row that used up their repairs and did not pass pause it as well. A change held for another reason, such as a path that waits for me, does not count.

## Why

GitHub has a [merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) of its own. It is there for public repositories of an organization, and for private ones on Enterprise Cloud. A repository under my own account has none. A line on this computer works with the one required check that Landing asks for anyway. I have not tried Landing on a branch that requires GitHub's queue.

I looked at testing several changes together and merging them as one. It is faster when most of them pass. When one fails, finding which one costs more turns, and taking a merge back would take the good ones with it. One change per merge keeps the way back simple.

I also looked at keeping every waiting change up to date with the base. That runs each one's checks after every merge ahead of it, and only the last run counts.

## Consequences

- With a check of ten minutes, five changes that finish together need about an hour to merge.
- A slow or stuck change in front holds the others for up to its own minutes.
- Three unlucky changes stop a night that a fourth might have saved. The usage they would have burned until morning is the larger risk, since a test that broke on this computer fails every change the same way.
- The line knows only what CrewKite merges. When another person pushes to the base, the change in front takes that in too, up to ten times.
- The controller saves the place with the landing. After a restart it still needs permission to go on. When I start a stopped change again, it joins the line again, even if it keeps its pull request.
