# 0064. A chat thread's effects and webhook posts have a ledger row

- Status: Proposed
- Date: 2026-12-04

## Context

A chat thread writes a branch on Accept, moves a branch on a remote on Push, changes pull requests and runs on GitHub, and posts webhook events. Only the GitHub writes had a journal, `remote_effects` ([ADR 0028](0028-journal-project-commands-and-remote-effects.md)). A push to a remote that is not GitHub and a webhook post kept no record.

After a crash the controller could send an effect twice, or say something was done when nobody checked. A pull request opened just before a crash was matched by branch, head and time, so one someone else opened from that branch matched as well.

## Decision

- One table, `effect_ledger`, holds a row per effect with its state, the authority a read checks, a line and the process group of a plain push.
- Accept from a chat thread, a push to a plain remote, every GitHub write and every webhook post write their row before they dispatch. AcceptCandidate keeps its `publications` journal, which already commits before the branch is written.
- Requested, dispatched and unresolved are open. Committed means the authority's answer named the result, verified means a later read showed it, acknowledged is a webhook receiver's yes, refused means the authority turned it away, cancelled means withdrawn before dispatch, and settled is the person's word, never counted as done. A row only moves forward, except that a read can make a committed row verified.

### Accept

- Accept's row shares its attempt ID and commits with the attempt. The branch is written in a later transaction. Accept with no checks answers outcome-unknown and writes the branch after its command commits.
- At start an open Accept row is read against the branch in the project. A branch that holds the commit verifies it and moves the thread on. A missing branch refuses it, and the thread says to accept again. A read that cannot tell, including a git older than 2.43, leaves it unresolved.

### Plain push

- A read verifies a row or leaves it unresolved, and only git refuses one, by its answer to a push this controller ran or when it cannot start, as when it is missing from PATH.
- The row records the push URLs `git remote get-url --push --all` lists, at most 16, and git's process group while git runs. A start makes a running push unresolved, and a start or a Check that finds the group gone clears it.
- git's answer refuses the row only when the remote has one push URL, since git pushes to each in turn and a later one can fail after an earlier one landed. A git that CrewKite killed never refuses. Only git's own report of this push, or its last word when that shows it stopped before sending and no line before it shows git reached the remote, refuses a row. Lines a hook, an ssh wrapper or a credential helper print never count. The GitHub write journal decides a push by the same rules, and never refuses or quotes a push whose output it had to cut.
- A read lists the branch at each URL the row recorded, and verifies the row when every one holds its commit, at the tip or below later commits, without a fetch. A read that insteadOf sends to another URL, or whose URL git cannot name, proves nothing and leaves the row unresolved. A URL CrewKite prints drops its user and password.
- Before it sends, a push reads every open push of its thread and every open push of its branch in the project. It waits while an earlier git of the branch runs, or while an open row that shares a push URL with it cannot be read. When an open row of the branch exists and every push URL already shows the commit, it records a verified row and sends nothing.
- A push that lands verifies the thread's open pushes to the same URLs that its commit holds. A verified push becomes the thread's lease, and its last push when it is the latest accepted commit.

### Check and Settle

- Check and Settle on a plain push send `ReconcileRemoteEffect` and `SettleRemoteEffect`. Check reads one row and says when nothing changed. Settle takes the person's word only after a Check in the same controller read the remote and left the row open.
- Changes shows each open plain push and each GitHub write with no result, with Check and Settle.
- An Accept in progress, a GitHub write that is confirmed, sent or unknown, and an open plain push hold the thread's delete.

### GitHub writes and webhooks

- A GitHub write keeps the rule of ADR 0028, and its row shares its `remote_effects` ID. This ADR changes 0028's read for a GitHub push: a read never refuses it, a missing branch or one holding another commit leaves it unknown with Check and Settle, and a read that insteadOf sends elsewhere proves nothing.
- A pull request CrewKite opens ends its body with `<!-- crewkite-effect <ID> -->`. Reconcile adopts the only marked pull request that is open or merged from the confirmed branch onto the confirmed base. A marked one closed with no merge refuses the write. Two marked ones, or one on another branch or base, leave it unknown.
- A webhook post is not sent without its row, and sends the row's ID as `Idempotency-Key` on both tries. A 2xx acknowledges the row, a 4xx other than 408 or 429 refuses it, and any other end leaves it unresolved, never posted again and holding nothing. Each start prunes webhook rows unchanged for 30 days.

## Why

I kept the existing journals, whose tests protect claims I rely on. The ledger sits beside them and costs one write per state change.

A start reads only local refs, since a read of a remote would spend the person's credentials without a click. The remote is read when a duplicate could happen, at the next push, and when the person chooses Check.

A read of a remote never refuses a push, because a read can be wrong in ways I keep finding: git landing the push after the read, a mirror git reads in place of the push URL, a URL changed since the push. A wrong refusal tells the person a push did not happen when it did. A row left open costs a Check or a settle. git's answer about a push it ran and watched to the end is the only fact about that push.

Matching a pull request on branch, head and time adopted ones other people opened. The controller writes the ID into the body itself, so a match on it names this write. I still require the branch and base, because a body can be copied. I dropped the head because anyone who can push to the branch moves it.

## Consequences

- More pushes wait on the person. A branch that is missing or still at the lease no longer ends a row, so the thread cannot be deleted until Check finds the commit or the person settles it.
- A crash between spawning git and recording its group leaves a row with no group, which reads as ended. If that git still runs, the read only leaves the row open, and the lease refuses whichever of the two pushes lands second.
- A push waits while an open row of its branch shares a push URL that cannot be read. Check and Settle on that row free it.
- A push with no answer to a remote whose reads insteadOf rewrites needs a Settle by hand, even when the rewrite only switches protocol.
- A pre-push hook that stops the push, or a mirror remote, leaves the row unresolved.
- A webhook endpoint that ignores `Idempotency-Key` can get a second try after a timeout.
- No screen reads the ledger beyond a thread's open pushes yet.
