# 0062. A recipe graph is data the runner obeys

- Status: Proposed
- Date: 2026-12-04

## Context

A recipe keeps the crew, the run settings, the checks and the trigger ([ADR 0057](0057-a-recipe-is-one-file-and-only-a-saved-version-runs.md)). The plan runner decides the rest in code ([ADR 0045](0045-the-orchestrator-proposes-and-the-controller-assigns.md)). Each slice runs build, review, fix and merge in that order, with at most two fixes. The builder takes every slice, and the fixer takes a hard one when it runs a model of its own. Local takes a slice only as a crew member whose window holds the slice's files, and a Local build that outgrows the window goes to the builder once. One set of checks runs at each slice's gate, after each merge and at Accept. The challenger runs once, after the last slice.

So I can save a graph and run it again, but I cannot change its shape. I cannot send the easy slices to Local and the hard ones to my strongest model. I cannot keep a slow check out of the slice gate and still require it at Accept. A crew holds one builder, so two subscriptions cannot build side by side in one plan.

## Decision

- A recipe file may say `schema: 2`. Schema 2 adds an optional `graph` and named builders. A schema 1 file that carries either is refused with one line that asks for schema 2.
- `graph.steps.review.rounds` is 0 to 3, the most reviews one writing slice gets.
- `graph.steps.fix` holds `by`, either the fixer or the builder that took the slice, and `fixes`, 0 to 2, the most fixes one slice takes whatever asked for them.
- `graph.steps.challenge.when` is `end`, `each-slice` or `never`. A challenge of each slice is one read-only lane step between the fixes and the merge. Its findings go to the fixer inside the same limit of two fixes. A report recipe challenges once, at the end.
- `graph.assign` is an ordered list of up to 8 rules. A rule matches on what the plan already says about a slice: its difficulty, whether it only reads and whether its files fit the Local window. A field left out matches any value. The first rule that matches sends the slice to a named builder or to the fixer. A slice no rule matches goes to the crew's builder. A recipe with no rules assigns as the runner does today.
- `graph.local.fallback` turns the one move from Local to the builder on or off. It stays on unless the recipe turns it off.
- `graph.checks` names the checks of the slice gate, the merge and Accept, each a list of commands from the recipe's own `checks`. A stage left out runs every enabled check. An empty list runs none.
- A crew still names each of its five roles at most once. Beside them it may list up to two named builders, each with a provider, a model, an effort and its subagent switch. Once it does, the builder role takes a name too. A name has 1 to 24 characters, starts with a letter, holds letters, digits, spaces and hyphens, and differs from every other builder name in the crew whatever the case. `fixer` is not a builder name, since a rule sends slices to the fixer by that word.
- A named builder can run on any provider, Local included. A slice goes to Local through a builder on Local and a rule that sends it there.
- A rule may send hard slices to a builder on Local only while the fallback is on.
- Every field schema 2 adds is optional and has no default. A schema 1 file parses to the same value and the same hash it had before schema 2. A schema 2 file with no graph runs exactly as schema 1.
- The contract refuses a graph its recipe cannot carry: a rule that names a builder or a fixer the crew lacks, a step whose role the crew lacks, and a check stage that names a check the recipe does not hold. The runner refuses a recipe it cannot honor in full. It never skips a field.
- One pure function resolves the recipe and the crew into the policy a plan runs, and states the runner's present behavior as the default of each value. The editor's dry run uses the same function with no model call.
- Slice assignments, turns and result records name the builder that ran them, so two builders on one model keep separate rows in the results.

## Why

I keep the graph as data for the reason ADR 0057 gives for the recipe ([ADR 0002](0002-authority-in-deterministic-code.md)). The controller reads the fields and applies its own limits. A script could raise them.

The hash rule decides how the schema grows. Every saved version and every armed schedule is named by the hash of the parsed recipe. If a schema 1 file parsed to a new value, even one with an empty graph filled in, every recipe would read as changed and every loop would pause until I saved it again. Optional fields with no default leave the old value alone. The cost is that a missing field and its default are two spellings of one graph, and they hash differently.

A rule reads only facts the plan already holds. A rule that needed a model to judge a slice at run time would hand assignment back to a model, and ADR 0045 keeps it with the controller.

Named builders sit beside the roles because the runner and the crew editor assume one member per role. A list beside the roles leaves every existing crew valid and gives a rule a name to point at. I cap a crew at three builders. Each one draws on a subscription while the plan runs, and three is as many as I can follow in the run view.

Local per slice goes through a builder because Local is a provider like the others, and a builder on Local is the smallest way to give it slices. A hard slice needs the fallback because its files can fit at plan time and still outgrow the window once the model starts reading. Without the fallback that slice fails.

The challenge of each slice shares the fix limit. A limit of its own would let one slice take four fixes, and a run would cost more than the person planned. The editor shows what the setting adds before the save: challenging each slice of an eight-slice run adds up to eight turns.

## Consequences

- The runner has to ask the resolved policy wherever it now looks a role up by name. Until it honors a schema 2 field, it has to refuse a recipe that sets one.
- An older CrewKite refuses a schema 2 file with one plain line, the strict schema's own refusal.
- Result records made before this name no builder.
- A loop's budget needs a limit for the provider of each named builder, as [ADR 0058](0058-a-schedule-cannot-be-saved-without-a-budget.md) asks for every provider a run can reach.
- This leaves out step kinds a person defines, cycles, script steps, a recipe that calls another, and any change proposed from results, which [ADR 0060](0060-a-recipe-changes-from-results-only-through-a-proposal-i-approve.md) covers.
