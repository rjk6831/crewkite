# 0065. The controller picks each plan's graph from a locked catalog

- Status: Proposed
- Date: 2026-12-04

## Context

A recipe can carry a graph the runner obeys ([ADR 0062](0062-a-recipe-graph-is-data-the-runner-obeys.md)). A plan with no recipe runs whatever its crew implies: a reviewer turns on the review, a fixer takes the fixes, a challenger argues at the end. That behavior has no name, nothing records it, and a person cannot see or change it before a plan runs.

A few coordination patterns keep coming up in agent work: one builder alone, a fixed chain of stages with a gate between them, a builder with a reviewer, an orchestrator handing slices to isolated builders, several reviewers in parallel, and a long job worked one feature at a time. I want each of them as a named graph a person can pick, without letting a model write and run its own orchestration.

## Decision

- CrewKite ships six graphs in `packages/contracts/src/graph-catalog.ts`: Solo, Pipeline, Tandem, Balanced, Fan-out review and Long run. Each entry has an ID, a name, the crew roles it needs and a schema 2 graph. Entries are data. The catalog is locked, so a person can pick a graph and cannot edit one.
- An entry the runner cannot run says so in a typed field with the step it lacks and why. Pipeline needs fixed stages with their own gates, and Fan-out review needs reviewers running in parallel with one merged report. The selector never picks these, and the controller refuses them. Long run starts from a saved feature loop and stays out of the plan picker.
- One pure function, `selectGraph`, picks a plan's graph when the orchestrator's plan arrives. Its rules run in order and the first that fires decides:
  1. A Long run feature loop starts one feature in an isolated thread at project HEAD. Its plan records the Long run graph with the rule `feature-loop` and names the feature. The graph keeps one writing slice and the feature's declared checks, which come from the saved recipe.
  2. A recipe run follows its saved version while that version exists. When it holds a graph, the plan runs it. When it holds none, each role in the recipe's crew runs its step, as recipe runs did before. Once the recipe is forgotten, its runs fall to the rules below.
  3. The catalog graph the runner can run whose review, fix and challenge roles are exactly the crew's. Solo has none, Tandem has the reviewer, and Balanced has all three.
  4. When no catalog graph has those roles, each role the crew has runs its step.
- For a plan with no recipe, every graph rule 3 picks resolves to exactly the policy the crew ran before graphs had names. Existing threads run as they did.
- The pick, its rule and its reason go on the plan card and on a row of their own in `plan_graphs` (migration 029), one row per plan. Deleting the thread deletes its rows. The card and the command line show the pick as one line, such as "Graph: Tandem. The thread's crew is Tandem." The table checks the rule and that a graph ID is present exactly when the rule picks from the catalog. The list of graph IDs lives in the contract, which the store parses before each write, so a new catalog entry needs no migration.
- A plan starts at its first Run, when Glide runs it as it arrives, or when a report turn runs it again, and the plan records that it started. Until then it has not started: it waits for Run, or the person cancelled it before Run. Its graph can still change. A plan stored before plans recorded this counts as not started while it is stopped and no slice has a turn, which takes in a plan the runner stopped before its first slice turn.
- A pick the rules made follows the crew while the plan waits or is stopped. A finished plan keeps the graph it ran. A crew change picks again and rewrites the card and the row, so the card shows what the next Run starts. Every Run, the first and each one after a stop, writes the graph it starts to the card and the row.
- A person can change the graph of a plan before the plan starts with `SetChatPlanGraph`, checked against its schema at the controller. The controller refuses the change once the plan has started, on a recipe run while the recipe's saved version exists, for a graph the runner cannot run, and for a graph that uses a role the crew lacks. A changed pick replaces the row's pick with the rule `person`.
- The plan card shows the picker until the plan starts. It hides the picker while the card shows a recipe's pick, in Glide and on a card stored with no graph. After a recipe is forgotten, the picker shows once the card has moved to the crew's pick.
- A person's pick binds crew changes only while the plan runs. On a plan that is not running a crew change applies, and Run refuses with the line that names the role the pick needs. The person restores the role, undoes the pick before the plan starts, or asks for a new plan. No state holds the crew. Clearing the crew counts as a crew change.
- A running recipe plan binds crew changes by the recipe it started with, even after the recipe is forgotten.
- `RunChatPlan` can carry the graph the card showed. The controller compares the card's stored pick, by rule and graph ID, with the pick the Run would start, so a move between two picks with no catalog graph counts too. When the pick moved, the controller writes the new pick to the card and the row, then refuses the Run with "The graph changed to Solo. Check the plan card and press Run again." The next Run starts the graph the card now shows. When the pick has not moved but the Run names another graph, the controller refuses it with the same line and writes nothing. A card stored before plans had a graph never counts as moved, and shipped clients send no graph ID for it, since the card shows none. The desktop app and the command line send the field. A Run without it starts as before.
- A pick that cannot be written to its row stops a new plan with "Plan stopped: the graph the plan runs could not be recorded." A Run, a graph change or a crew change whose pick cannot be written is refused with "The graph pick could not be recorded."
- A model may draft a graph. Only the controller runs one, and only the person approves a new shape. Nothing in this record lets a model add a graph to the catalog or run one it wrote.

## Why

I name the graphs so a person can see the shape of the work before it runs and compare runs by shape later. A row per plan makes that comparison a query over one table. A thread deleted for good keeps nothing, so its rows go with it.

The rules read only the recipe and the crew. I looked at rules over the checks set, the providers connected and the allowance left. Each of them would make the same crew run differently from one day to the next, and every existing thread would change under them. I want existing threads to run exactly as before. A rule over those facts can come when a graph needs it.

The last rule exists because a saved crew can hold any mix of roles. A crew with a reviewer and a challenger and no fixer matches no catalog graph. Forcing it onto the nearest one would drop a step it runs today.

I keep Pipeline and Fan-out review in the catalog so a person can see the fixed stages and gates or the parallel reviews each would need. Harness shows these as unavailable previews. Their typed gaps keep them out of the plan card's picker and selection rules.

Harness also draws the Long run feature loop. It starts from a saved recipe and stays out of the ordinary plan picker. The recipe holds the feature list. Each attempt records its feature and any verified candidate in run history. The catalog diagrams show the shape of the work and carry no run state, turn estimate or run control.

Keeping graphs as data follows [ADR 0002](0002-authority-in-deterministic-code.md). A model that writes and runs its own orchestration has unbounded cost, cannot be checked before it acts, and turns a prompt injection into a change of control flow.

## Consequences

- A person's pick runs as that catalog graph's data. While the plan runs, a crew change has to keep the roles the graph uses, the way it does for a recipe's graph. A graph the rules picked keeps following the crew, as plans always have.
- A person can pick Solo or Tandem on a crew that has a fixer. Those graphs leave the fixes to the builder, yet a hard slice still goes to the fixer to build, because slice routing reads the crew and the graph does not cover it.
- Pipeline and Fan-out review need stages with gates and parallel reviewers with a merged report, respectively.
- Long run selects the earliest feature without a verified candidate. I can change the feature list only by saving the recipe again. Each attempt records its feature and any verification in the run history, and an unchanged declaration retains its progress across recipe versions and controller restarts. A failed or interrupted attempt stays with its thread for retry. A provider limit during a writing turn stops the feature with its draft unverified. The loop holds before repeating it.
- Only the controller's passing declared checks on the exact merged candidate verify a feature. The verification records the candidate's base, tree digest and check run IDs. A verified candidate waits for Accept and remains separate from project HEAD. Accept requires the whole verified tree. A dependent feature waits for the previous candidate's actual acceptance and a match at project HEAD. A changed candidate refuses Accept, and a missing intended base holds a dependent feature.
- The row records the latest pick only, the one the card shows. It is written when the plan arrives, on each change of the pick and at each Run. While the plan runs and once it finishes, the row holds the graph its latest Run started. While it waits or is stopped, a rules pick follows the crew, so the row holds the graph the next Run would start. A pick the person replaced is not kept, and the rule `person` marks that the person chose.
- Only the desktop app changes a pick. The command line shows the graph line and sends it with Run, and it has no command to change the graph.
- A model drafting a graph from a description is later work, and it has to build on this catalog and these rules. The flow charts build on them already: the Graphs card in Settings > Project > Harness opens all six built-in graphs at full size. It draws Solo, Tandem and Balanced from the policy the runner resolves. The compact chart under the plan card follows the plan's pick. Both charts leave the pick to the plan card.
