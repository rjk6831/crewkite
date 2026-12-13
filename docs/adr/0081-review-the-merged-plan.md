# 0081. Review the merged plan before the crew finishes

- Status: Proposed
- Date: 2026-12-13

## Context

Two slices can each pass review and disagree about a field name. The first reader who sees both changes is the challenger, after the merge. A challenge that finds that mismatch and ends the run leaves the repair to me.

[ADR 0011](0011-finite-review-methods.md) bounds the rounds a reviewer can start. I want the same bound on work that starts after the merge.

## Decision

I give a writing plan one review of the whole change against the plan base. The crew's reviewer takes it. On a crew without one, the last writing slice's builder takes a fresh read-only turn. A challenge due at the end runs next. A recipe that already challenged each slice gets no second challenge.

The readers get the plan, the diff and the latest check output. Resuming the writer's session would give them the writer's explanation of why the change works. I keep that out of the review. Two readers on the same family still give me process independence only.

Each reader ends with a findings count. I ask once for a missing count and stop if the second answer still lacks it. Findings from either reader go to the last writing slice's builder for one fix on the thread copy. The merge checks run on those bytes. A failure stops the plan with the output.

In Balanced and Glide, Solo runs the gate and its repairs before reviewing a change on the builder's model. A closing repair runs the gate again. When the gate has used both fixes, a review with findings stops the chain. I can switch that review off. Manual starts no extra turns.

## Consequences

A clean plan costs one more read of the whole diff. A plan with findings can cost one more writing turn and a run of the merge checks. I accept that cost. There is no review of the closing fix.

The finish names the commands and exit codes. The thread keeps the check output. When no check ran, the finish says so. A reader's count of zero tells me what the reader found. It says nothing about whether the code runs.
