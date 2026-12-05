# Crew and permissions

A thread has two controls that decide how much happens without me. Flight mode decides what runs after my message. The Permissions policy decides which asks the client or CrewKite answers for me. They overlap in Balanced, so this page lays out both. [ADR 0038](adr/0038-crew-and-flight-modes.md) records the flight modes. [Provider routes](providers.md#chat-adapters) holds the per-client detail.

The scratch copy is the thread's own working copy of the project. Nothing a turn writes there reaches the project until I accept it.

## Flight mode

| Mode | What runs after a builder turn | What asks | What runs on its own |
|------|--------------------------------|-----------|----------------------|
| Manual | Nothing. Every step is a message. A plan waits for Run on each slice or Run plan. The orchestrator's brief asks for no checks. If a slice names one anyway, or an earlier plan declared some, Run refuses it, since nothing runs them. | Whatever the Permissions policy says. | Nothing beyond the policy. |
| Balanced | The project checks that are on, the reviewer, up to two fixer rounds, the challenger, then one closing line. A plan waits for Run plan, with a family picker per slice. | A command outside the read-only set, network access, an edit outside the scratch copy, a delete and any tool CrewKite cannot classify. The Permissions policy does not apply to the builder. | Read-only commands inside the scratch copy, edits inside it that are not deletes, and, once I allow them for the thread, the project checks after each writing turn. |
| Glide | The same chain, to the end. A plan starts at once and shows Stop. | Only what the Permissions policy does not cover, a check whose command or script changed, and a project's design preview, once per thread, even under Allow all. | Read-only commands inside the scratch copy, and everything the policy allows. |

A thread with no crew is Manual. Entering Glide turns automatic handoff on. If I turn it off, Glide stops on a usage limit like the other modes.

The read-only set is `ls`, `cat`, `head`, `tail`, `wc`, `rg`, `grep`, `find` and the git subcommands `status`, `diff`, `log` and `show`. A command the check cannot parse as read-only goes to me.

Balanced starts every builder turn with the client set to ask each time, and the controller answers the safe asks itself. That keeps the Permissions policy from loosening what Balanced asks about.

## Permissions policy

| Policy | Client mode at launch | What CrewKite answers | What asks |
|--------|-----------------------|-----------------------|-----------|
| Ask each time | OpenAI asks for every file change and for every command outside its short read-only list. Anthropic runs in its default mode. Google asks for every tool call it routes to permission. | Nothing, except kinds I allowed for the thread and, in Balanced and Glide, read-only commands inside the scratch copy. | Every edit, every command and network access. |
| Allow edits | OpenAI asks as above and CrewKite answers edits inside the scratch copy. Anthropic runs in accept-edits mode. Google asks as above and CrewKite answers edits inside the copy. | An edit whose reported paths all lie inside the scratch copy. | Commands, network access, an edit outside the copy, an edit that names no path and any tool CrewKite cannot classify. |
| Allow all | OpenAI lets its sandbox decide and asks only to leave it. Anthropic runs in accept-edits mode and CrewKite answers every tool ask. Google answers every ask that offers an allow. | Every command, and every edit inside the scratch copy. | An edit outside the copy. Network access under OpenAI. A tool of one of my MCP servers above the ceiling I set for it. |

Three things apply to every row:

- Allow for this thread records a kind of action, such as commands or edits, and answers it in later turns. It never covers a tool CrewKite cannot classify and never covers a file outside the scratch copy. Choosing Ask each time again clears the grants. An ask of an allowed kind that still comes to me says why on its card, such as "Asked because the command runs outside the scratch copy."
- An ask answered without me shows as one muted line under its tool card, such as "Allowed for this thread" or "Allowed: read-only command in the scratch copy". A full card means I am asked, or I answered.
- Under Allow all with the Anthropic client, every command and tool call the model proposes runs without a question, network fetches included. The sandbox that limits OpenAI is not there. [Provider routes](providers.md#anthropic) says more.
- A delete counts as an edit under Allow edits and Allow all when its path lies inside the copy. Only Balanced asks about deletes. The OpenAI and Google clients report a delete in their own change type. The Anthropic client deletes through shell commands, which Balanced already asks about.

## Roles that only read

The reviewer, advisor, challenger, orchestrator, the side question and a read-only slice never write to the scratch copy. They ignore both controls, and allowed kinds never reach them.

- OpenAI runs them under a never-ask policy in a read-only sandbox narrowed to the scratch copy.
- Anthropic allows Read, Grep and Glob and declines any ask.
- Google and Local refuse writes in the adapter.

A turn that only reads can run while another turn does. A side question starts at once beside the builder, even while the builder waits on an ask, and leaves that ask to me ([ADR 0050](adr/0050-a-side-question-runs-beside-the-active-turn.md)). The controls above describe the builder, so they hold whichever role runs beside it.

## Usage stops

A usage stop keeps a thread from spending a provider's allowance past a line I set: "When Anthropic reaches 5% left, pause." The inspector's Crew tab has a Usage stops section with one row per metered provider, set to No stop until I pick a percent and an action. The percent is a whole number from 1 to 99, read against the provider's tightest window. A reading acts when its percent left, rounded down as the rail shows it, is at that percent or below. Local has no allowance and takes no stop. [ADR 0069](adr/0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md) records the decision.

Each crew role and each named builder can carry its own stop, which replaces the thread's stop for that provider on that role's turns. A role with none reads "Uses the thread's stop". A side question and an advisor's turn always use the thread's stop. Saved crews carry no role stops in 1.0.0, so a saved crew I pick for a new thread starts with none. When I swap the crew on a thread that has role stops, the roles and builders the new crew keeps keep their stops.

| Action | In a thread | In a plan |
|--------|-------------|-----------|
| Pause | The queue pauses and the thread says no new turn starts on that provider. | Only that provider is held, for the role or builder whose stop it is. A held slice says so once: "Slice 2 is held. Anthropic is at 4% left, past the stop for the reviewer at 5% left." Other roles' steps and steps on other providers finish, and when nothing else can move the plan ends paused with "Run them from the plan card." |
| Hand off | The step or the thread moves to the provider automatic handoff would pick, whether automatic handoff is on or not, with "Reason: the stop for Anthropic at 5% left." It moves once per message, and a thread I already moved stays where I put it. | The step opens on the next provider: "Slice 2 continued on OpenAI from Anthropic. Reason: the stop for Anthropic at 5% left." |
| Stop | The thread says it stopped and why, and the queue pauses. | No new step opens on any provider. Open turns finish, then the plan ends stopped. |

CrewKite reads each metered provider's usage after every turn ends, unless a reading from after that turn ended is under 30 seconds old. Under a stop it also reads at a plan's permission card. Before a turn starts on a provider with a stop, it waits for that provider's first read since launch, up to two minutes, then for any earlier turn on it to end, then for a reading that came in after the newest turn on it ended anywhere in CrewKite, asking every 15 seconds for two minutes at most. A reading counts only when every window that applies to the model came in after that point and after the provider's last sign-out. The thread says it is waiting as soon as the first wait starts, and the turn is judged against the stop that stands when the waits end. A side question never waits for the turns running on its provider: it judges the newest reading after the last finished turn, waits four minutes at most, and a line that keeps it back says the running turns are not in that reading. Nothing cuts a running turn, so the setting says "The turn that crosses the line finishes. This thread can go at most one turn past it." The stop does not see other threads on the same provider, task runs or use of the account outside CrewKite until the next reading.

A reading that is still unknown after the wait pauses the work, whatever the action, and the line says CrewKite has no current usage reading for that provider. Unknown never counts as under the line.

A handoff by a stop finds no taker when every other provider has no allowance or credits it may spend, is on an API connection, or is known at or below the stop the moved turn would run under there. In a plan, a provider the stop already holds takes nothing either. It then pauses with "Paused. No other provider can take this step." In a plan it keeps the slice's recorded base and checks it before the next provider starts. When a push, a pull request write or another write has no settled result, the handoff line and the next provider's packet name it as a write not to start again. The stop never retries or settles that write. I check it in Changes.

A scheduled run's thread can also have a stop. The loop's limit is checked first and its line wins.

The forecast shows beside the stops, under the composer while a message is drafted and above Run plan on the plan card. One line per provider says how much of a window the same work took before, such as "About 12 to 24% of OpenAI's weekly window for 3 slices, from 9 past slices. Stop set at 5% left." It needs 5 past slices or sends on the same provider, model, effort, graph and flight mode, and until then it says "No history yet for Anthropic: 3 of 5 past slices." A send's line follows the model and effort picked in the composer. It comes only from turns CrewKite measured, and a slice or send with a turn that failed, was stopped or has not ended does not count. When a provider's models were measured on different windows, the line says so and shows no range. Changing or clearing a stop lets a running plan judge each step again.

From a terminal, `crewkite thread usage-stop <task-id> <openai|anthropic|google> <1-99> --pause|--handoff|--stop` sets a stop, with `--role <role>` or `--builder <name>` for one role, and `crewkite thread usage-stop <task-id> <provider> --off` clears it. `crewkite thread forecast <task-id>` prints the forecast for the next send, `--plan` for the slices a plan has not run, and `--json` for the read itself. `thread show` lists the stops, and `thread send` and `thread new` print the forecast on stderr before they send, for the model the message goes to.
