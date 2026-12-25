# 0087. A change lands without me only inside rules I saved

- Status: Proposed
- Date: 2026-12-25
- Amends: [ADR 0008](0008-isolated-writers-local-branch-acceptance.md) for who may accept, [ADR 0038](0038-crew-and-flight-modes.md) for what follows a finished chain, and [ADR 0058](0058-a-schedule-cannot-be-saved-without-a-budget.md) for a scheduled run that lands

## Context

Every change in CrewKite ends at my click. Accept, push, open and merge each wait for me. For a small fix in a project with good checks, that click is most of the time the change takes.

Merging without a reader is a different risk from the rest of CrewKite. The text a model reads can come from a stranger: an issue, a file in the repository, a page it fetched, the log of a failed job. A model that follows such text can write a change that looks fine and is not. If the same change can also edit the tests, the workflow or the rules that let it through, no later gate means anything.

Some of this is out of reach. A coding client with a shell runs as me. Under Allow all, the Anthropic client has no sandbox, so a model there could run `git push` or `gh` itself with my sign-in, whatever CrewKite decides. The rules below cover what CrewKite does with a finished change. What a model can do inside its turn is the Permissions policy's job.

## Decision

- Landing is a setting per project. It starts off, and off means nothing changes.
- It has four levels: accept to a new local branch, open a pull request, merge it, and deploy after the merge. Each level includes the ones before it.
- The rules live in CrewKite's database. No file in the project can set them or loosen them.
- Loosening the rules, starting a landing by hand and resuming after a pause are refused while a model turn runs in any thread. Merge and deploy also need an explicit confirmation when I save them.
- A landing starts when the thread's work finishes in Balanced or Glide, or when I start it. A run that a loop started lands only where a second switch, also off, says so.
- The gate reads the change from Git objects against the base. It never reads a model's account of it. These always wait for me, with no switch: files whose names start with a dot, workflows, hooks and agent instructions, whatever the checks run, deploy settings, database migrations, anything shaped like a key, links, programs, files that are not text, hidden characters, comments that silence a check, and a test removed or skipped. Changed tests and dependencies wait unless I say otherwise. So does a change outside the paths I allow, inside the ones I hold, or over the size I set.
- A landing needs a review of the exact files with no open findings, asked for by CrewKite's own brief. By default the reviewer is a provider that wrote none of the change. It also needs at least one check. The checks run on the exact commit that would go out.
- A failed check, an open finding or a failed job on GitHub starts a repair, which is a fix and a new review. Repairs, minutes, merges per day, files, lines and the usage a provider must have left all have limits. At a limit the landing is held.
- Only the commit that passed is pushed. A merge names that commit. It goes out while the base is where the gates read it. A base that moved goes into the change first, and every gate runs again.
- A merge needs GitHub to require at least one check on the base, and a green run of one from a GitHub app. It takes no state GitHub calls less than clean, asks for no bypass, and stops when anyone asks for changes on the pull request.
- One merge per project settles at a time. CrewKite watches the checks on the base after it. A red one, or a deploy that fails, pauses landing in the project until I resume it.
- A deploy starts one GitHub workflow that I name. CrewKite holds no deploy key and runs no deploy command.
- I can stop a thread's landing, pause a project or pause everything at any moment. The rules, the pause, the time limit and my last message are read again right before each write leaves this computer. A message from me holds the landing.
- Undo opens a pull request that reverts the merge, and I merge that one.
- Each landing keeps the rules it ran under, its commits, its pull request and one line for each step. The lines are never edited.
- After a restart, a landing that was only reading GitHub goes on. Any other is held.

## Why

I put the decision in code because a review from a model is evidence I cannot fully trust. No findings is one condition among several. A model that was talked into approving a change still leaves the paths, the lines and the checks to get past.

The files that always wait are the ones that could change the next decision. A model that edits a workflow can turn off the check that would have caught it. I made these fixed because a switch would be used once for convenience and then forgotten.

I ask GitHub to require a check because everything else runs on the computer the model also ran on. A required check runs on GitHub, on the commit, with its own copy of the workflow. If a model ever got past CrewKite, that check is the boundary that still holds.

I chose a named workflow for deploys because GitHub already keeps the deploy keys, records the run and can ask a person to approve its environment. A deploy command on this computer would put those keys where a model with a shell can read them.

Loosening waits for running turns because a model with a shell could call the same command line I do. This closes the easy path. It does not stop a process a model left behind, which is one more reason for the required check.

I ruled out three other designs. GitHub's own auto-merge would keep going after I press Stop here. Letting the reviewer decide would make its words the authority, which [ADR 0002](0002-authority-in-deterministic-code.md) rules out. A file in the repository would let a change grant itself permission.

## Consequences

- Code reaches the base branch that nobody read. The pull request says so in its first line, and so does the thread.
- The rules catch known shapes. A bad change in plain code, inside the allowed paths, with passing checks and a review that missed it, will land. The project's own checks decide how often that happens.
- The gate knows the check commands and the script files they name. It does not follow a script that calls another one deeper down. Hold those paths by hand.
- Between the last read of the base and the merge, someone else can push. GitHub merges both. Turning on "Require branches to be up to date before merging" closes that gap.
- Landing needs a crew with a reviewer from another provider, or the looser reviewer rule. A thread with no crew is Manual and never lands.
- A repair spends allowance while I am away. Grok reports no plan reading on some accounts, and then a repair on it is held unless I set the usage limit to 0.
- A copy too large to date within its time limit has no review CrewKite can match to its files, so its landing is held.
- The local branch I have checked out does not move. I pull the merge as I would any other.
- Landed commits carry my name and sign-off, since they go out under my identity.
- The landings, their steps and the pull request writes are tested against throwaway repositories with a scripted model and a pretend `gh`. No landing has merged or deployed on GitHub yet.
