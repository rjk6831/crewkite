# Terms

Five words name the parts of a project's setup in CrewKite: context, hooks, loops, graphs and results. This page says what each one is here and where it lives. The file on disk and the CLI use one more word. A recipe is a graph with its hooks and its loop, saved as one JSON file in the project ([Proposed ADR 0057](adr/0057-a-recipe-is-one-file-and-only-a-saved-version-runs.md)).

| Term | What it is here | Where I set it | Where it is kept |
|------|-----------------|----------------|------------------|
| Context | What a turn is given before it starts. The project notes go to every turn. The writing rules and the project's design system go to every turn that writes. | Settings > App > Rules for the writing rules. Settings > Project > Context for the project notes. The Design page in the rail for the design system. | Writing rules and notes in the controller's database. The design system as one file in the project ([Proposed ADR 0055](adr/0055-a-project-design-system-is-one-file-in-the-w3c-tokens-format.md)). |
| Hooks | Checks that run on their own: after each turn that writes and after each merge of a slice, in Balanced and Glide, and at Accept. | A thread's Crew tab. The Hooks section of a recipe. | Per thread in the database. In the recipe file, for runs of that recipe. |
| Loops | A recipe's trigger, budget and work source. A recipe that has them starts on its own, inside the budget. | The Loop section of a recipe. The Loops view lists them and pauses, resumes or restarts one. | The trigger, the budget and the work source in the recipe file. The state and the counts in the database ([Proposed ADR 0058](adr/0058-a-schedule-cannot-be-saved-without-a-budget.md)). |
| Graphs | The order a plan runs its steps in and who runs each. Six are built in, and a recipe can set its own. | The Graph section of a recipe. The plan card, before Run, for one plan. The Graphs card in Settings > Project > Harness draws the built-in graphs and each recipe's graph as a flow chart, and changes none. | The built-in graphs ship with CrewKite. A recipe's graph is in its file, and each plan's pick is in the controller's database ([Proposed ADR 0065](adr/0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md)). |
| Results | One record per step of a plan: who ran it, what the first check and the first review said, and what became of the change. | Nothing to set. The Results view shows counts, and `crewkite results` prints and exports them. | In the controller's database, on this device ([Proposed ADR 0059](adr/0059-results-stay-on-the-device.md)). |

The Recipes page gives Graph, Hooks and Loop one line each in its empty state and beside its list. Each row in the list names Hooks when the recipe has a check command and Loop when it has a trigger or an armed loop. Together the five make up a project's harness: what the project sets up around each turn. Settings > Project > Harness shows all five for one project, and a Recipes row that counts the project's recipes. Each row has one line on whether it is set up and a button. The Context, Hooks, Loops, Recipes and Results buttons open the place that changes that part. The Graphs button moves to the Graphs card under the rows, which shows each graph. A graph changes in a recipe, or on the plan card for one plan.

## Graph steps

Every graph runs its steps in one order. A run splits the request into slices, builds each slice in its own copy, runs the slice checks, reviews, fixes what a check or the review found, merges, runs the checks on the merged copy, has the challenger argue against the result, and stops at ready for Accept. A graph cannot add a step or change the order. It sets how many review rounds and fixes a slice gets, who fixes, when the challenger runs, which builder takes which slice, whether a Local build that outgrows its window is built again, and which checks run at each stage ([Proposed ADR 0062](adr/0062-a-recipe-graph-is-data-the-runner-obeys.md)). A step a graph leaves out does not run, so a crew with no reviewer has no review. The ordinary plan picker offers Solo, Tandem and Balanced. For each plan the controller picks the one of those three whose roles the crew has, and I can pick another of them on the plan card before Run. A crew none of them fits runs a step for each role it has. A recipe run follows its recipe's graph ([Proposed ADR 0065](adr/0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md)).

A report recipe keeps the split and the challenge. Its slices only read, it has no review, fix or check, it merges nothing, and it ends with one closing message from the orchestrator. Report runs are off in this release. A report recipe with no trigger saves, one with a trigger is refused at the save, and running one is refused with a sentence that says so.

Graphs I can draw myself are not in this release.

## Long run

Choose Long run as the work of a recurring Glide loop. Give each feature an ID, a request and the recipe checks that verify it. The loop starts one feature at a time from project HEAD and keeps its progress across restarts. A feature is verified when its checks pass on the exact merged copy and that copy holds a change. The run then waits for Accept. A feature that depends on the previous one waits until that candidate is accepted and its verified files are at project HEAD.

If checks fail, retry the feature in its thread or discard the failed attempt before resuming the loop. The loop uses the recipe's allowance and waiting limits. Each candidate stays isolated until I accept it. The loop leaves branch publication to me. [Proposed ADR 0065](adr/0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md)

## What the CLI calls them

The CLI shares the word loop: `crewkite recipe list`, `crewkite loop list`, `crewkite results`. `crewkite recipe show` prints a recipe's crew and its checks under those two names. Inside the controller the stored names still say schedule, in the table `recipe_schedules` and in commands such as `ReadSchedules`. They show in `--json` output and nowhere else a person reads, so they stayed.
