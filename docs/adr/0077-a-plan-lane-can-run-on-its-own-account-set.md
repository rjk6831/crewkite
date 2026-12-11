# 0077. A plan lane can run on its own account set

- Status: Proposed
- Date: 2026-12-11

## Context

[ADR 0075](0075-a-second-subscription-account-per-provider.md) puts each thread on one account set, and its consequences say a plan's slices run on their thread's set. A plan with four lanes on set 1 then spends one OpenAI account and one Anthropic account while the second accounts sit idle. ADR 0075 also says unattended work should split its lanes across both sets before Run, and the plan card had no way to do that.

The plan itself comes from the orchestrator as JSON. A set carried in that JSON would let a model choose the account a lane bills to.

## Decision

This record amends the line of ADR 0075 that a plan's slices run on their thread's set, and leaves that record's text as it is.

- The plan card shows each lane's set when the lane's provider has a second account and no hand assignment carries the lane. Before the plan starts I can put a lane on set 1 or set 2. Once it starts, by Run or by Glide, each lane keeps its set.
- The set lives in the plan card's state and never in the orchestrator's plan, so no model can name one.
- A lane with no set of its own runs on the thread's set at the moment it runs. A lane with a set resolves that set on each provider the way the thread would: set 1 is the first sign-in, set 2 the second account, and a provider with one account lends it to both. A crew role or an API connection I assigned by hand stays as assigned.
- The change names the orchestrator turn that made the plan, and only the thread's current card takes it. The model picks the plan ID and can repeat one.
- Set 2 is refused on a home with no second account, the rule that already guards the thread's set. On a provider with one account, set 2 runs on that account.
- A recipe's thread starts on the recipe's set, and its lanes follow the thread. I can still move a lane before Run.
- The sibling guard holds per lane exactly as it holds per thread. A lane never moves to the sibling account on its own. A credit pause, a usage stop and the plan's handoff rule never land a lane on the sibling of an account that lane or its thread has run on.
- Only my click puts work on the other set. The click is on a lane before Run, on the thread's set chip, or on Continue on set 2. How a thread moves between accounts at a limit does not change, and the set pause stays as ADR 0075 describes it.

## Why

Splitting lanes is how ADR 0075 already asks me to keep both accounts busy with no pause to wait on. The card is where every other routing choice of a plan sits: in front of me, before Run. Choosing a lane's set is the same consent as choosing the thread's set, made for one lane.

I ruled out letting the orchestrator propose a set per lane. It already decides the work. Which account pays for that work stays with me.

I ruled out changing a lane's set after start. A running lane that changes accounts is the move ADR 0075 leaves to my click on the limit card, and a set that cannot change mid-run keeps that line easy to check.

The guard reads every turn the thread ran since I last chose its set, lanes included. With lanes on both sets, a provider whose two accounts have both run is closed to automatic moves for every lane of the plan. The thread's own automatic handoff is closed on that provider too, until I choose a set again. That is stricter than one lane needs. I accept it, since it never lands work on a sibling.

## Consequences

- `SetChatPlanSliceSet` carries the thread, the plan, the orchestrator turn, the slice, the set or null, and `consent: 'explicit'`. Null puts the lane back on the thread's set. The card sends the set I click.
- A plan card stored before this record reads as it did: no lane has a set, so every lane follows its thread.
- The busy guard, the credit gate, the handoff ranking and a usage stop's reading use the account a lane resolves, so two lanes of one plan on OpenAI 1 and OpenAI 2 run side by side.
- A usage stop that holds a provider for a member of the plan holds both of that provider's accounts. That is wider than the lane's own account, and it never moves work.
- The plan's usage forecast still reads the thread's account, and the card's assignment reads the thread's set when the plan is proposed. A later change can read each lane's. The run itself always checks the lane's own account.
- The terminal has no command for a lane's set yet. A plan started from the CLI runs every lane on its thread's set.
