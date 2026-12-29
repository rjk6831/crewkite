# Crew and permissions

A thread has two controls that decide how much happens without me. Flight mode decides what runs after my message. The Permissions policy decides which asks the client or CrewKite answers for me. They overlap in Balanced, so this page lays out both. [ADR 0038](adr/0038-crew-and-flight-modes.md) records the flight modes. [Provider routes](providers.md#chat-adapters) holds the per-client detail.

The scratch copy is the thread's own working copy of the project. Nothing a turn writes there reaches the project until I accept it.

## Flight mode

| Mode | What runs after a builder turn | What asks | What runs on its own |
|------|--------------------------------|-----------|----------------------|
| Manual | Nothing. Every step is a message. A plan waits for Run on each slice or Run plan. The orchestrator's brief asks for no checks. If a slice names one anyway, or an earlier plan declared some, Run refuses it, since nothing runs them. | Whatever the Permissions policy says. | Nothing beyond the policy. |
| Balanced | The project checks that are on, the reviewer, up to two fixer rounds, the challenger, then one closing line. A plan waits for Run plan, with a family picker per slice. | A command outside the read-only set, network access, an edit outside the scratch copy, a delete and any tool CrewKite cannot classify. The Permissions policy does not apply to the builder. | Read-only commands inside the scratch copy, edits inside it that are not deletes, and, once I allow them for the thread, the project checks after each writing turn. |
| Glide | The same chain, to the end. A plan starts at once and shows Stop. | Only what the Permissions policy does not cover, a check whose command or script changed, and a project's design preview, once per thread, even under Allow all. | Read-only commands inside the scratch copy, and everything the policy allows. |

In Balanced and Glide, a crew with an orchestrator sends my message to it first. The composer names the orchestrator and its model. Clicking the name takes me to Orchestrator in Crew. In Manual or with no orchestrator, the composer picks the builder's model. In an existing thread a change in either place updates both. It leaves the other roles and my saved crew alone. Before the first message, an automatic crew assigns its unpinned roles around my pick. If the first send fails, a retry uses the settings I see when I send again.

The fixer gets my original request with the findings. If I asked it to leave tests alone and the reviewer suggests a new test, the brief tells the fixer to leave that finding open and say why. This instruction does not change which edits the scratch copy permits.

When the chain ends, the change waits for me to accept it. In a project that turns on [Landing](landing.md), a finished change from Balanced or Glide goes on to a branch, a pull request, a merge or a deploy inside the rules I saved there.

A thread with no crew is Manual. Entering Glide turns automatic handoff on. If I turn it off, Glide stops on a usage limit like the other modes.

The read-only set is `ls`, `cat`, `head`, `tail`, `wc`, `rg`, `grep`, `find`, `sed -n` with lines to print, and the git subcommands `status`, `diff`, `log` and `show`. A line of several, joined by `|`, `&&`, `||` or `;`, counts when each command in it does. CrewKite reads the line word for word, the way a shell does. A line that holds a variable, a substitution, a brace list, a file to write or anything else it does not read goes to me. So does a path that goes up with `..` from a link, because the disk goes up from the folder the link leads to. A pattern such as `src/*.ts` counts as every name it can stand for, so one that fits a link out of the copy goes to me too.

Balanced starts every builder turn with the client set to ask each time, and the controller answers the safe asks itself. That keeps the Permissions policy from loosening what Balanced asks about.

`rg` reads ignore files that nobody named and prints a line in one that is no valid pattern. A search goes to me when a folder it goes through, or one above it in the copy, holds an ignore file that links out of the copy, or a `.git` of its own. `rg --debug` goes to me as well, and so does a search through more than 20,000 folders. `rg` still reads my global Git ignore file and the ignore files in the folders above the copy, so a broken line there can show in the turn.

## Permissions policy

| Policy | Client mode at launch | What CrewKite answers | What asks |
|--------|-----------------------|-----------------------|-----------|
| Ask each time | OpenAI asks for every file change and for every command outside its short read-only list. Anthropic runs in its default mode. Google asks for every tool call it routes to permission. | Nothing, except kinds I allowed for the thread and, in Balanced and Glide, read-only commands inside the scratch copy. | Every edit, every command and network access. |
| Allow edits | OpenAI asks as above and CrewKite answers edits inside the scratch copy. Anthropic runs in accept-edits mode. Google asks as above and CrewKite answers edits inside the copy. | An edit whose reported paths all lie inside the scratch copy. | Commands, network access, an edit outside the copy, an edit that names no path, an edit of a file [a client runs or loads by itself](providers.md#a-projects-own-openai-settings), and any tool CrewKite cannot classify. |
| Allow all | OpenAI lets its sandbox decide and asks only to leave it. Anthropic runs in accept-edits mode and CrewKite answers every tool ask. Google answers every ask that offers an allow. | Every command, and every edit inside the scratch copy. | An edit outside the copy. An edit of a file a client runs or loads by itself. Network access under OpenAI. A tool of one of my MCP servers above the ceiling I set for it. |

Three things apply to every row:

- Allow for this thread records a kind of action, such as commands or edits, for the provider and sign-in the asking turn ran under. Later builder and fixer turns on that sign-in get it. A turn on another provider, or on an API connection, asks again. It never covers a tool CrewKite cannot classify and never covers a file outside the scratch copy. Choosing Ask each time again clears every grant, and signing a provider out in Settings clears what that provider was allowed. A thread that is on Ask each time already has the button Ask each time again under Permissions in the inspector, which does the same. An ask of an allowed kind that still comes to me says why on its card, such as "Asked because the command runs outside the scratch copy." or "Asked because you allowed commands on Anthropic. Each provider and sign-in asks for itself."
- A project can hold files that a client runs or loads by itself, such as Google hooks or a `.codex` folder. CrewKite asks about them before the client starts, under every policy. Allow once covers that turn. Allow for this thread covers the thread's later turns and plan slices on the same provider and sign-in, also after a restart. That answer ends the way any thread grant ends. Allow for this project covers the same files on that sign-in in every thread, including new ones, for up to 30 days. The question gives the end date and time. Ask each time again in any of its threads ends it. Both choices cover only the file versions I approved. If I restore them, a saved answer can apply again. [Google](providers.md#googles-own-rules-and-files) and [OpenAI](providers.md#a-projects-own-openai-settings) have the details.
- While I am marked as [away](away.md), CrewKite refuses what would ask me, and the thread goes on. Allow all then covers edits alone, except that OpenAI, Anthropic, Google and Local also run commands, in a sandbox. Google and Grok start [under rules of CrewKite](away.md#google-and-grok-under-rules-of-crewkite). Otherwise a request waiting on me stays open in the thread. Once it has an answer, I can open the call to see the question and my choice. For an automatic answer the call names the rule, such as "Allowed for this thread" or "Allowed: read-only command in the scratch copy".
- Under Allow all with the Anthropic client, every command and tool call the model proposes runs without a question, network fetches included. The sandbox that limits OpenAI is not there. [Provider routes](providers.md#anthropic) says more.
- A delete counts as an edit under Allow edits and Allow all when its path lies inside the copy. Only Balanced asks about deletes. The OpenAI and Google clients report a delete in their own change type. The Anthropic client deletes through shell commands, which Balanced already asks about.

## Roles that only read

The reviewer, advisor, challenger, orchestrator, the side question and a read-only slice never write to the scratch copy. They ignore both controls, and allowed kinds never reach them, with one exception for installed packages. The Permissions control says so under every policy, because Allow all does not stop a Google or Grok review from asking before it reads anywhere else outside the scratch copy.

While the thread is on Allow all, CrewKite answers a Google or Grok ask on these turns when it is a plain read or search and every path it names resolves inside `node_modules` at the top of the project. This holds in every flight mode, Balanced included. The ask stays in the thread as allowed by the Permissions policy. These still come to me:

- A path that leaves the folder through a link, such as a workspace package linked to its source.
- An ask that names one path inside and one outside, a file that does not exist or a value CrewKite cannot place.
- Every ask when `node_modules` is itself a link.

A package folder can hold a secret, and a review that reads it sends it to that provider. A thread on Ask each time or Allow edits asks first. [Proposed ADR 0086](adr/0086-a-review-under-allow-all-reads-installed-packages.md) records the choice.

- OpenAI runs them under a never-ask policy in a read-only sandbox narrowed to the scratch copy.
- Anthropic allows Read, Grep and Glob and declines any ask.
- On Google, CrewKite declines every ask for a command or an edit. Where my own Antigravity settings would answer such an ask with a yes, the client starts on CrewKite's rules, or it does not start. A command or an edit that still finishes stops the turn. [Google's own rules and files](providers.md#googles-own-rules-and-files) has the limits.
- Local refuses writes in the adapter.

A turn that only reads can run while another turn does. A side question starts at once beside the builder, even while the builder waits on an ask, and leaves that ask to me ([ADR 0050](adr/0050-a-side-question-runs-beside-the-active-turn.md)). It stays as one line where I asked it, and a failed one never holds the builder's queue ([ADR 0070](adr/0070-a-side-question-stays-in-place-and-fits-its-models-window.md)). The controls above describe the builder, so they hold whichever role runs beside it.

## Usage stops

A usage stop keeps a thread from spending a provider's allowance past a line I set: "When Anthropic reaches 5% left, pause." The inspector's Crew tab has a Usage stops section with one row per metered provider, set to No stop, with a blank percent, until I pick an action. Each action names the percent it would set, which is 5 unless I type another first. The percent is a whole number from 1 to 99, read against the provider's tightest window. A reading acts when its percent left, rounded down as the rail shows it, is at that percent or below. Local has no allowance and takes no stop. [ADR 0069](adr/0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md) records the decision.

Each crew role and each named builder can carry its own stop, which replaces the thread's stop for that provider on that role's turns. A role with none names what it runs under, such as "Same as the thread: pause at 5%" or "Same as the thread: no stop". A side question and an advisor's turn always use the thread's stop. Saved crews carry no role stops in 1.0.0, so a saved crew I pick for a new thread starts with none. When I swap the crew on a thread that has role stops, the roles and builders the new crew keeps keep their stops.

| Action | In a thread | In a plan |
|--------|-------------|-----------|
| Pause | The queue pauses and the thread says no new turn starts on that provider. | Only that provider is held, for the role or builder whose stop it is. A held slice says so once: "Slice 2 is held. Anthropic is at 4% left, past the stop for the reviewer at 5% left." Other roles' steps and steps on other providers finish, and when nothing else can move the plan ends paused with "Run them from the plan card." |
| Hand off | The step or the thread moves to the provider automatic handoff would pick, whether automatic handoff is on or not, with "Reason: the stop for Anthropic at 5% left." It moves once per message, and a thread I already moved stays where I put it. | The step opens on the next provider: "Slice 2 continued on OpenAI from Anthropic. Reason: the stop for Anthropic at 5% left." |
| Stop | The thread says it stopped and why, and the queue pauses. | No new step opens on any provider. Open turns finish, then the plan ends stopped. |

CrewKite reads each metered provider's usage after every turn ends, unless a reading from after that turn ended is under 30 seconds old. Under a stop it also reads at a plan's permission card. Before a turn starts on a provider with a stop, it waits for that provider's first read since launch, up to two minutes, then for any earlier turn on it to end, then for a reading that came in after the newest turn on it ended anywhere in CrewKite, asking every 15 seconds for two minutes at most. A reading counts only when every window that applies to the model came in after that point and after the provider's last sign-out. The thread says it is waiting as soon as the first wait starts, and the turn is judged against the stop that stands when the waits end. A side question never waits for the turns running on its provider: it judges the newest reading after the last finished turn, waits four minutes at most, and a line that keeps it back says the running turns are not in that reading. Nothing cuts a running turn, so the setting says "The turn that crosses the line finishes. This thread can go at most one turn past it." The stop does not see other threads on the same provider, task runs or use of the account outside CrewKite until the next reading.

A reading that is still unknown after the wait pauses the work, whatever the action, and the line says CrewKite has no current usage reading for that provider. Unknown never counts as under the line.

A handoff by a stop finds no taker when every other provider has no allowance or credits it may spend, is on an API connection, or is known at or below the stop the moved turn would run under there. In a plan, a provider the stop already holds takes nothing either. It then pauses with "Paused. No other provider can take this step." In a plan it keeps the slice's recorded base and checks it before the next provider starts. When a push, a pull request write or another write has no settled result, the handoff line and the next provider's packet name it as a write not to start again. The stop never retries or settles that write. I check it in Changes.

A scheduled run's thread can also have a stop. The loop's limit is checked first and its line wins.

The forecast shows beside the stops, under the composer while a message is drafted and above Run plan on the plan card. One line per provider says how much of a window the same work took before, such as "About 12 to 24% of OpenAI's weekly window for 3 slices, from 9 past slices. Stop set at 5% left." It needs 5 past slices or sends on the same provider, model, effort, graph and flight mode, and until then it says "No history yet for Anthropic: 3 of 5 past slices." A send's line follows the model and effort that answer it. For an orchestrator it covers the reply or plan. The plan card forecasts the slices separately. It comes only from turns CrewKite measured, and a slice or send with a turn that failed, was stopped or has not ended does not count. A thread on a second account reads only that account's past turns, so until it has 5 of its own the line says no history yet. Its history starts fresh when I forget the account and add it again. When its client reports another identity than before, as after a sign-out and a sign-in to another account in the same connection, the turns before that count no percent, the same as turns before a provider sign-out. When a provider's models were measured on different windows, the line says so and shows no range. Changing or clearing a stop lets a running plan judge each step again.

From a terminal, `crewkite thread usage-stop <task-id> <openai|anthropic|google> <1-99> --pause|--handoff|--stop` sets a stop, with `--role <role>` or `--builder <name>` for one role, and `crewkite thread usage-stop <task-id> <provider> --off` clears it. `crewkite thread forecast <task-id>` prints the forecast for the next send, `--plan` for the slices a plan has not run, and `--json` for the read itself. `thread show` lists the stops, and `thread send` and `thread new` print the forecast on stderr before they send, for the model the message goes to.

## Account choice

With a second OpenAI or Anthropic account connected ([Preview](providers.md#two-accounts)), the composer shows a set chip with Set 1 and Set 2, and the inspector's Crew tab offers an Account control for the thread and for each role, beside Use API billing. The chip assigns that set's OpenAI and Anthropic accounts to the thread in one step. A new thread starts on set 1, or on the set with more room when I turn on balancing in Settings. The chip names each account that differs from its set. The Account control lists the provider's ready accounts by label. A role's choice covers only that role's turns on that provider.

Once the thread has used a provider, that provider's account is fixed ([ADR 0084](adr/0084-a-thread-keeps-the-account-it-has-used.md)). The Account control then shows it as text and says why. The chip still moves the providers the thread has not used, and the thread names each account that stayed. When none is left to move, the chip shows the set as text.

On the plan card, each lane on OpenAI or Anthropic shows Set 1 and Set 2 when that provider has a second account. Before Run I can move a lane to the other set. After Run the card shows each lane's set and it stays fixed. A lane that follows a thread holding a second account by hand names that account beside the chip, as the composer does. A lane that a builder's own account or an API connection carries shows no chip, since a set does not move it. A lane I leave alone runs on the thread's set. A recipe's thread starts on the recipe's set, and its lanes follow the thread ([ADR 0077](adr/0077-a-plan-lane-can-run-on-its-own-account-set.md)). `crewkite thread use-account <task-id> <1|2> --confirm` makes the thread's choice from a terminal, and without `--confirm` it assigns nothing. `crewkite thread new --account 2` starts a thread on set 2. [Routing](routing.md#account-sets) says what happens when a set reaches its limits.

A grant from Allow for this thread stays with the account it was given on, so the second account of a provider asks for itself.

## Handoff

A thread moves to another provider when I switch, on a usage limit, on a usage stop set to hand off, or when credit spending is off. A missing provider moves a plan slice by the plan's handoff rule. A limit in the middle of a plan step moves [that step](#a-limit-in-the-middle-of-a-plan-step). What I set for the thread moves with it: the flight mode, the Permissions policy, my MCP servers' settings and the project checks I allowed. Each is read again when the next turn starts. What I allowed in answer to a provider's ask stays with that provider and its sign-in, so the provider that takes over asks again ([ADR 0067](adr/0067-allow-for-this-thread-stays-with-the-provider-and-sign-in-it-was-given-on.md)).

Before a turn starts, after any wait, CrewKite checks the sign-in it runs under. A provider I signed out of in Settings refuses the turn and the move to it until I press Connect. A turn assigned to an API connection is checked by the connection's own state, so a disconnected or forgotten connection refuses its turn and the provider's own sign-out does not. Signing a provider out, disconnecting Local or moving it to another endpoint, and disconnecting or forgetting a connection each drop what threads allowed on it. So do a new OpenAI or Google sign-in, an Anthropic sign-in check or a Google step that finds the family signed out, and a check that finds a connection signed in to another billing mode. A turn already running when I sign out runs to its end with what it was allowed at launch, and an Allow for this thread I give in it covers only that ask.

Allow all differs by provider. OpenAI runs inside its sandbox under it and Anthropic runs with none, so an automatic handoff from OpenAI to Anthropic under Allow all lets more run without asking.

Ask each time chosen during a turn narrows what CrewKite answers from then on. An Allow for this thread I gave earlier in that same turn can still answer on Anthropic, Google and Local until the turn ends.

### A limit in the middle of a plan step

When a provider reaches its limit during a slice's build, review, fix, challenge or merge fix, the step waits in its lane and opens again on the next provider: "Slice 2 continued on OpenAI from Anthropic. Reason: usage limit reached." The other lanes keep running ([Proposed ADR 0089](adr/0089-a-step-a-limit-cut-short-moves-to-the-next-provider.md)).

- The switch Continue on another provider when a limit is reached decides. With it off, the slice fails, the plan stops and I run the slice again from the plan card.
- A usage stop I set for that provider and role is asked first, since a provider at its limit is past any stop. Pause holds the slice and the plan ends paused, Stop ends the plan, and Hand off moves the step with the switch on or off.
- The next provider comes from the thread's handoff order and stays inside the lane's account set. A move never goes back to a provider the slice ran out on, or to one my message ruled out. A later step set to another model on that provider still tries it, since a provider can meter one model on its own. Local takes a build only when it fits the window.
- An unfinished build or fix keeps its files. The next provider works in the same slice copy, and its brief names each file the earlier turn changed so it checks them first. A build that had written nothing starts from a fresh copy.
- A step waits when its next provider is busy with another turn. With no provider left, the plan stops and the thread says why.

A step a loop's own limit kept back, a feature of a Long run and a turn on an API connection do not move this way. They fail or stop as they did before.
