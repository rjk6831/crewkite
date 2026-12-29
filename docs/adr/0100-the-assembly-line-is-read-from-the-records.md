# 0100. The assembly line is read from the records

- Status: Proposed
- Date: 2026-12-26
- Extends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md), with a page that shows every change on its way out

## Context

With Landing, loops and issues several changes of a project move at the same time. I can open each thread and see where it stands. I can't see all of them, or tell whether the line as a whole does good work. A number such as "nine merged this week" also says little when four of them needed a repair and one was taken back.

## Decision

A page named Assembly line shows one line for each project that has Landing on. Every change stands at one station, in the order the work goes through them: build, review, fix, checks, queue, merge, watch and deploy. A line ends at the station its rules end at.

The page has no records of its own. The controller works out the station from the thread and from the step of its landing, each time the page asks. The same read counts the changes, from the same landings. Nothing is written and no provider is asked.

A change is the work of a thread up to its merge, or up to where the rules end. One that was held and started again is still the same change, and counts once. These are the numbers, for the last day, 7 days or 30 days:

- In and out: the changes that got on the line, and those that went as far as the rules let them.
- Right the first time: landed with no turn that fixed anything and held by no gate, of all changes that came to an end. A fix the crew made before landing counts as a fix.
- Repaired, taken back, held for me, and taken off by me.
- The time from the first turn of the work to its end, as the middle one of the landed changes.
- The tokens and the API cost that the clients reported for the changes that came to an end. Where some turns reported nothing, the page says how many did.

## Why

A second set of counters would drift from the record the first time a write fails between the two. The record of a landing is chained ([ADR 0096](0096-each-line-of-the-record-carries-the-one-before-it.md)), so numbers that come from it can be checked against it.

I set right the first time against everything that ended, the held ones and the ones I took off too. Set against the landed ones alone it would look better on a line that holds half of its work.

I used the middle time because one change that waited a weekend for me would move an average by hours.

The queue comes before the merge, and the watch before the deploy, because Landing works in that order. The checks on GitHub belong to the merge once it is the turn of a change.

## Consequences

- Each read goes through the threads and landings again. With 1,000 changes of 5 turns each in one project, a read of 30 days took about 110 ms in the cloud, and one of 7 days about 60 ms. The page reads at most every two seconds while threads move, and the rail once a minute.
- A thread on Manual, a run that only reports and a thread I keep out never get on the line. A question in a thread shows at build while it runs, because nobody can know before its end that it changes nothing.
- Work that stopped leaves the page after the days that are shown. A question that is still open stays.
- Undo counts a change as taken back when I press it, although I still have to merge that pull request.
- The time includes the hours a change waited for me or for a usage limit.
- The tokens leave out side questions.
- The command line doesn't show the line yet.
