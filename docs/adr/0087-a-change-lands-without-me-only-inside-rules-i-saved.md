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
- The rules live in CrewKite's database. No file in the project can set or loosen them. They hold for the GitHub repository the remote named when I saved them, and a remote that names another one holds every landing.
- Where changes may merge or deploy, only the CrewKite window can loosen the rules, start a landing or resume after a pause. The desktop makes a secret for each controller it starts, hands it over on a pipe, and marks these three commands with it as I give them. It keeps none of the three to send again. Merge and deploy also need an explicit confirmation when I save them. It counts for the repository the question named and for no other.
- Rules that reach a merge count only while the controller holds my yes to exactly these rules. The yes is in its memory and in no file, so each start of the app asks once more per project. Tighter rules keep it. Until I give it, no landing starts there, and one that a restart cut off is held.
- A pause holds until I resume. If its row leaves the database by another hand, it still holds until the controller stops.
- Below that, a terminal can do the same while no model turn, check, preview or other command of a project runs. Rules that let less through, Stop and Pause never wait.
- A landing starts when the thread's work finishes in Balanced or Glide, or when I start it. A run that a loop started lands only where a second switch, also off, says so.
- The gate reads the change from Git objects against the base, and then every commit that would be pushed. It never reads a model's account of it. These always wait for me, with no switch: files whose names start with a dot, workflows, hooks and agent instructions, whatever the checks run, a package that is new, gone or renamed, deploy settings, database migrations, anything shaped like a key, links, programs, files that are not text, hidden characters, comments that silence a check, lines that end a program as a success, and a test removed or skipped. Changed tests and dependencies wait unless I say otherwise. So does a change outside the paths I allow, inside the ones I hold, or over the size I set.
- What the checks run is read from the base: the workflows, the project's own actions, the build files, the settings of test and lint tools, the scripts of each package and my check commands, and every file they name, followed from script to script. A package of the project that a check calls by its name counts as the files its manifest names.
- A kind of file the gate does not know as source, documentation, markup or style waits until a path I allow names the kind. Source in a project's own script, tool, build and config folders waits the same way.
- A landing needs a review of the exact files with no open findings, asked for by CrewKite's own brief. Where changes merge or deploy, the reviewer is a provider that wrote none of the change, whatever was saved. Below that it is the default. It also needs at least one check. The checks run on the exact commit that would go out.
- While landing is on, every check of the project runs in the sandbox of [ADR 0091](0091-run-the-nights-programs-in-one-sandbox.md), by day too. It reaches only the sites the rules list. CrewKite does not switch landing on where the sandbox does not hold, and it holds a landing whose sandbox stopped holding. No repair is spent on that.
- A failed check, an open finding or a failed job on GitHub starts a repair, which is a fix and a new review. Repairs, minutes, merges per day, files, lines and the usage a provider must have left all have limits. At a limit the landing is held. Where changes merge or deploy, two repairs are the most, and a change gets two fixes in all, with those of its crew before the landing. The limits count a landing with all its repairs, and a repair starts no landing of its own.
- Only the commit that passed is pushed. A merge names that commit. It goes out while the base is where the gates read it. A base that moved goes into the change first, and every gate runs again.
- A merge needs GitHub to require at least one check on the base, and a green run of one from a GitHub app. A required check that GitHub skipped is no pass. It takes no state GitHub calls less than clean, asks for no bypass, and stops when anyone asks for changes on the pull request. All of it is read once more right before the merge.
- A write that went out is recorded with its result, whatever I press meanwhile. A landing stopped during its merge still records the merge, counts it, watches the base and offers Undo. It starts no deploy.
- One merge per project settles at a time. CrewKite watches the checks on the base after it. A red one, or a deploy that fails, pauses landing in the project until I resume it. A deploy needs a check that passed on the merge commit.
- A sandbox that does not hold and a spent budget would stop the next change too. Either one pauses landing in the project, with its reason, until I resume it. The sandbox is attacked again before the pause ends. A budget is spent when it stops work that no other provider takes, so a handoff the thread allows pauses nothing.
- A deploy starts one GitHub workflow that I name. CrewKite holds no deploy key and runs no deploy command.
- I can stop a thread's landing, pause a project or pause everything at any moment. The rules, the pause, the time limit and my last message are read again right before each write leaves this computer. A message from me holds the landing.
- Undo opens a pull request that reverts the merge, and I merge that one.
- Each landing keeps the rules it ran under, its commits, its pull request and one line for each step. The lines are never edited.
- After a restart, a landing past its push first reads what its own writes came to, and records a merge that went out. It merges and deploys nothing more without a new yes. Any other is held.

## Why

I put the decision in code because a review from a model is evidence I cannot fully trust. No findings is one condition among several. A model that was talked into approving a change still leaves the paths, the lines and the checks to get past.

The files that always wait are the ones that could change the next decision. A model that edits a workflow can turn off the check that would have caught it. I made these fixed because a switch would be used once for convenience and then forgotten.

The first draft of this record ran the checks as me, with my files and my sign-ins in reach. A change could then have pushed or merged by itself from inside its own test, before any gate had said yes. I held landing back until there was a sandbox. The checks after a reply run in it as well, because they run the same unread code a few minutes earlier, and because a check that passes in one place and fails in the other would only cost repairs.

I ask GitHub to require a check because everything else runs on the computer the model also ran on. A required check runs on GitHub, on the commit. If a model ever got past CrewKite, that check still stands. It is only as strong as what it runs, though: the workflow comes from the pull request, and so do its scripts. That is why the gate holds every file a workflow names. The change's ordinary code still runs inside the check, and code can end the program that tests it. I hold the plain forms of that, and I accept that the list is not complete.

No list of settings files is complete either. The first version of this gate named the ones it knew and let any other file through, which missed real ones. Holding every kind it does not know costs a line in the rules for a project whose changes often touch JSON or YAML. I take that cost, because the mistake then falls on the side of asking me.

I chose a named workflow for deploys because GitHub already keeps the deploy keys, records the run and can ask a person to approve its environment. A deploy command on this computer would put those keys where a model with a shell can read them.

Loosening takes the window because a model's shell and the project's own checks run as me and can read the token the command line uses. Waiting for them to end is enough for the lower levels, where I still merge. It is not enough for a merge, since a process that outlives its check can wait for a quiet moment. The secret is in no file, argument or environment variable, so a script cannot find it. It is no sandbox: a program that reads this app's memory or drives its window could still do it, and [SECURITY.md](../../SECURITY.md) already leaves malware that runs as me out of scope.

A mark on the command is not enough by itself. What the command saves lies in a database that the same script can write, and the script can start a controller of its own and save the rules through that. So the saved rules prove nothing about who saved them, and the yes has to be somewhere a file cannot stand in for it.

I looked at a key in the system's keychain first, which would sign the rules and let the yes outlive a restart. I ruled it out. A signed rule can be copied while merging is on and put back after I switched it off, and any counter that would catch this sits in the same files. On Windows and Linux, any program I run can also ask the key store for the key. A yes in memory has none of these problems and needs no key store. It costs me one confirmation per project each time I open the app. If that turns out to be too much for a project I merge in every day, the keychain is the design to come back to, with the weaker promise written down.

I ruled out three other designs. GitHub's own auto-merge would keep going after I press Stop here. Letting the reviewer decide would make its words the authority, which [ADR 0002](0002-authority-in-deterministic-code.md) rules out. A file in the repository would let a change grant itself permission.

## Consequences

- Code reaches the base branch that nobody read. The pull request says so in its first line, and so does the thread.
- The rules catch known shapes. A bad change in plain code, inside the allowed paths, with passing checks and a review that missed it, will land. The project's own checks decide how often that happens.
- A check that needs my files, a browser, Docker or a site I did not list fails in a project that lands. GitHub can run that check.
- Landing does not work on Windows, because there is no sandbox there yet.
- The design screenshots do not run in a landing's own repairs. The preview they open runs outside the sandbox.
- The gate follows the names it can read. A script name put together while a check runs, or one in a language it does not follow, is missed. So is a tool that Python or Cargo settings declare by a name of its own, and ordinary source that a check program imports, since following that would hold the code the checks judge. Hold such paths by hand.
- A terminal, and so a script of my own, cannot switch merging on. I have to open the app for it, at each start. A computer that restarts at night merges nothing until I come back.
- While merging is on, a program that runs as me can forge the records a landing works from in the database, such as a passed check. It could also merge with `gh` itself. The check GitHub requires is the gate that it cannot reach from here.
- Allowing dependencies lets a change replace a tool the checks use. The form says so.
- Between the last read of the base and the merge, someone else can push. GitHub merges both. Turning on "Require branches to be up to date before merging" closes that gap.
- Merging needs a crew with a reviewer from another provider. Below that, the looser reviewer rule does too. A thread with no crew is Manual and never lands.
- A repair spends allowance while I am away. Grok reports no plan reading on some accounts, and then a repair on it is held unless I set the usage limit to 0.
- A copy too large to date within its time limit has no review CrewKite can match to its files, so its landing is held.
- The local branch I have checked out does not move. I pull the merge as I would any other.
- Landed commits carry my name and sign-off, since they go out under my identity.
- The landings, their steps and the pull request writes are tested against throwaway repositories with a scripted model and a pretend `gh`. No landing has merged or deployed on GitHub yet.
