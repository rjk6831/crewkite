# 0089. A step a limit cut short moves to the next provider

- Status: Proposed
- Date: 2026-12-25
- Amends: [ADR 0045](0045-the-orchestrator-proposes-and-the-controller-assigns.md) for a usage limit on a slice, and [ADR 0052](0052-credit-spending-is-a-per-provider-switch-that-defaults-off.md) for a slice that reaches its limit and for a slice whose next provider is busy

## Context

A plan slice could move to another provider only between steps. When a provider reached its limit during a build, a review, a fix or a merge, the slice failed and the plan stopped. The rest of the plan waited until I came back and ran the slice again from the card, from a fresh copy. The edits the first provider had made were set aside.

ADR 0045 chose that because moving one lane meant moving the thread's pick, which the other lanes share. Lanes have since had their own selection for each turn, and ADR 0069 already opens a step on another provider when a usage stop asks for it. The reason is gone.

## Decision

- A step that ends on its provider's usage limit goes back to waiting in its lane, and opens again on the next provider. The step can be a build, a review, a fix, a challenge or the turn that resolves a merge conflict. The other lanes keep running.
- The thread's switch, Continue on another provider when a limit is reached, decides. With it off, the slice fails and the card runs it again, as before.
- A usage stop that covers the step is asked first. The provider reported its own limit, so it is past any stop I set there. Pause holds the provider and the plan ends paused. Stop drains the plan. Hand off moves the step, with the switch on or off.
- The next provider is the one automatic handoff would pick, in the thread's handoff order. It is never a provider this slice already ran out on, one my message ruled out, one a usage stop holds for that role, or Local when the slice does not fit its window.
- The pick stays inside the lane's account set.
- A limit counts against the model that reached it. A later step of the slice set to that model goes straight to the next provider. A later step my crew gives to another model on the same provider still opens there, and moves on if that model is out too.
- An unfinished build or fix keeps its files. The next provider works in the same slice copy, and its brief lists the files the earlier turn changed and says to check them first. A build that wrote nothing starts over from a fresh copy. A review, a challenge or a fix works from the same findings or check output as the turn that was cut.
- A merge conflict turn works in the thread's copy. The merge is still judged against that copy as it stood before the first attempt.
- A step whose next provider is busy waits for it. This now holds for the credit switch too, which used to pause the whole plan.
- When no provider can take the step, the slice fails and the plan stops with that reason. The plan also stops when the slice's recorded base moved, the check ADR 0066 makes before any handoff.

The thread writes one line per move: "Slice 2 continued on OpenAI from Anthropic. Reason: usage limit reached." It names any push or other write with no settled result.

## Why

The unfinished edits are work I paid for. A build that reached its limit after nine files out of ten should cost one more file. The risk is a half-written file that reads as finished. The brief names each file for that reason, and the slice still goes through the checks and the review its flight mode asks for before it merges.

I kept the pick inside the set. My rule is that work never moves to the same provider's other account, and a different provider in the other set would pass it. Every other automatic handoff stays in the set, the plan card shows each lane's set as fixed after Run, and a lane that crossed over would make that chip wrong. The cost is a plan that can stop while a provider in the other set still has allowance. A plan that has started keeps each slice's set, so using that provider takes a new plan with the lane on the other set before Run.

A move never returns to a provider the slice ran out on. Two providers that are both nearly out would otherwise pass a step back and forth.

I still open a later step on another model there because a provider can meter one model on its own, and the model for each role is my choice. The cost is one refused turn when the limit covered the whole provider and no reading showed it yet. I ruled out dropping the provider for the rest of the slice. That would take a reviewer I picked off the job for a limit it had not reached.

I ruled out waiting for the reset. A weekly window can be days away. I also ruled out carrying the first provider's conversation across. The files and the findings are the durable facts, as [ADR 0007](0007-recover-from-durable-facts.md) has it.

## Consequences

- The provider that takes over may be weaker at the job than the one I chose. The line and the turn's label show which one did the work.
- A step can move more than once, up to the number of providers in the set. Each one is a new session that reads the slice brief again, which costs tokens.
- Three cases still stop. A slice kept back by a schedule's own limit fails as [ADR 0058](0058-a-schedule-cannot-be-saved-without-a-budget.md) decided. A Long run feature that fails stays the next one for its schedule ([ADR 0065](0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md)). A turn on an API connection never moves on its own ([ADR 0056](0056-an-api-connection-spends-only-where-i-assign-it.md)).
- What ran out is kept in memory while the plan runs. A restart stops a running plan, so nothing is lost that a run would use.
- While a plan runs, a thread that ended on a limit shows no Continue card, since the plan is already moving the step.
- The orchestrator's own turn and the closing review, fix and challenge of the whole plan are outside this record and work as before.
- The tests use scripted providers. I have not yet watched a live provider run out in the middle of a slice and another finish it.
