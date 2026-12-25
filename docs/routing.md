# Usage and routing

CrewKite assigns work using what each subscription reports about remaining allowance and reset timing. This page defines how it reads usage and how the router decides.

## Usage observations

Each route has one or more windows: a rolling short window, a weekly window, a model-specific bucket, or a shared pool. The controller stores every reading as an observation:

| Field | Meaning |
|-------|---------|
| Route and window | Which account, model scope and window the reading belongs to |
| Value and unit | Used or remaining amount in the provider's own unit |
| Reset time | When the provider says the window resets, if it says |
| Observed at | When the reading was taken |
| Source | Provider report, client output, local counter or manual entry |
| Confidence | Reported, estimated or inferred |

Rules I hold the router and the UI to:

- Missing data is unknown. It never becomes zero usage or full allowance.
- A percentage needs a real denominator from the provider. Tokens generated or calls launched never become a quota percentage on their own.
- Each window stands alone. A reset of the short window does not refill the weekly window.
- When the clock passes a reset time, the window becomes reset-pending. It returns to normal only after a fresh observation confirms the reset.
- An HTTP 429 is evidence of a limit on that window. It is not proof of weekly exhaustion.
- Redrawing a gauge does not refresh it. The observation time stays visible.
- Other apps and machines can spend the same account. The controller reserves only what it dispatches.

Unlike units never combine. Subscription windows, API credits, local hardware and CI minutes appear in separate views.

The chat picker and the handoff ranking count a model-scoped window only for models whose ID carries the window's model tokens, and a provider or pool window for every model. Handoff ranks each family on the model it will run: the thread's last model on that family, then the Settings choice, then the catalog default. Another model's window does not drop or reorder the family. Google writer admission keeps the exact-ID exemption in [Google quota read](providers.md#google-quota-read) and counts that pool for every other model.

A chat thread picks the next provider on a limit with one of four handoff orders, set per thread. Most allowance left takes the highest percent remaining on the tightest window. Resets soonest takes the allowance that resets first while it has any left. Even spend divides percent remaining by hours until reset and takes the highest, counting any reset closer than fifteen minutes as fifteen. Local first takes Local while it is connected and ranks the rest as Even spend. Every mode skips a provider that is not connected or has no allowance left, and ranks a provider with no reading last, except Local under Local first. A provider with no allowance left stays in only when I turned on Allow credit spending for it and it reports credits it can spend; it then ranks after every provider with allowance, in every mode, so credits are the last thing spent ([ADR 0052](adr/0052-credit-spending-is-a-per-provider-switch-that-defaults-off.md)). Plan slices follow the same ranking, so a crew model on credits keeps its slices. A slice's step that reaches a limit partway moves by it too, and never back to a provider the slice ran out on ([Proposed ADR 0089](adr/0089-a-step-a-limit-cut-short-moves-to-the-next-provider.md)). Every mode also passes over a provider whose current reading is known at or below the usage stop the moved turn would run under there, whether the handoff came from a limit or from a stop ([Proposed ADR 0069](adr/0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md)). [ADR 0038](adr/0038-crew-and-flight-modes.md) records the modes.

## Routing sequence

The router is a deterministic function of the task, the resolved policy, the observations, the reservations and the clock. Given the same inputs it returns the same route and the same reasons.

1. Filter by hard rules: cancellation, privacy and data destination, required tools, model capability and explicit role pins.
2. Resolve every window that applies to each candidate route. Apply the stale or unknown usage policy the user chose.
3. Subtract controller reservations. Keep the configured review and recovery headroom.
4. Filter by slot capacity: per route, per provider, per role, local residency.
5. Apply the role's saved selection rule: ordered priority or reset-aware preference.
6. For reset-aware selection, apply hysteresis and minimum tenure so small fluctuations do not bounce work between providers.
7. Recheck revisions and observations inside the admission transaction, reserve, and record the receipt with chosen and rejected routes.

A pin outranks every soft preference. If a pinned route becomes unavailable, the router uses only a fallback the user approved for that role. Otherwise the task waits.

Ordered selection chooses the first eligible route in the saved primary and fallback order. Reset timing and selection tenure do not move a later route ahead of it. Reset-aware selection keeps the reset preference below, with saved order breaking ties. A role without an explicit selection rule retains reset-aware behavior. Both choices pass the same hard admission gates. [ADR 0021](adr/0021-explicit-route-order-and-review-floors.md) records the proposed extension.

## Account sets

Each of OpenAI and Anthropic can hold a second subscription account ([Preview](providers.md#two-accounts), [ADR 0075](adr/0075-a-second-subscription-account-per-provider.md)). An account set is one OpenAI account and one Anthropic account. Set 1 holds the two first sign-ins and set 2 holds the two second accounts. A provider with one account lends it to both sets. Google, Grok and Local belong to both.

Rules I hold the router to:

- A thread runs on one set. It resolves exactly one account per provider: the one in its set, or one I assigned by hand on the Crew tab. Ranking sees one account per provider and never an API connection, so no handoff order weighs account 1 against account 2.
- Once a thread has used a provider, it keeps that provider's account ([ADR 0084](adr/0084-a-thread-keeps-the-account-it-has-used.md)). The composer, the Crew tab and the CLI all refuse to move it to the other one. A provider the thread has not used can still go to either account by hand. OpenAI 1 to Anthropic 2 works. OpenAI 1 to Anthropic 2 to OpenAI 2 does not. To use the other account I start a new thread.
- A new thread starts on set 1. Settings has a switch, off by default, that balances new threads across sets: with it on, a new thread starts on the set whose tightest window has more room. The composer shows the choice and my send confirms it. A recipe names its set, and a loop follows its recipe.
- Automatic handoff across providers stays as shipped, inside the thread's set.
- A limit, a credit pause, a usage stop and the plan's handoff rule never land on the sibling of an account the thread has run on. That holds directly and through another provider, so OpenAI 1 to Anthropic 1 to OpenAI 2 is blocked the same as OpenAI 1 to OpenAI 2.
- A plan lane can run on its own set ([ADR 0077](adr/0077-a-plan-lane-can-run-on-its-own-account-set.md)). Before Run I can put a lane on set 1 or set 2 on the plan card, and it keeps that set once the plan starts. A lane with no set runs on the thread's set when it runs. A recipe's thread starts on the recipe's set, and its lanes follow the thread. The guard holds per lane: a lane never lands on the sibling of an account that lane or its thread ran on. A step a limit cut short stays inside the lane's set as well.
- An API connection never joins a set and never receives an automatic move.
- Each account reads its own windows and its own credit reading, stored together. The credit gate reads the resolved account's credits, and a usage stop and the forecast read its windows and history. No figure sums or averages two accounts, and a second account with no reading shows unknown, never full.

With a second account connected, a thread whose whole set is capped pauses with its checkpoint and shows a card. The card names each capped account with its reset time and offers Wait for reset and Choose a provider by hand. It never offers the other set.

Only a subscription cap shows that card. A safety refusal, an organization restriction, a suspension, a sign-in error, "Device limit reached" and a 429 with no limit evidence stop the turn with the provider's own words and offer no other account.

One turn per route runs at a time, so the two accounts of one provider can run side by side in different threads, or as builder and reviewer in one crew. A message in a thread still waits for that thread's running turn, and a turn never moves between accounts while it runs. The queue of 8 per thread is unchanged.

## Reset-aware preference

The preference spends allowance that would otherwise expire, while it protects enough capacity to finish and review the work. Thresholds attach to a specific window and can depend on time to reset, role and task class. The numbers below are examples I use to test the logic. They are not defaults.

At observation time, route A (OpenAI) reports 80% weekly allowance remaining with the reset in two days. Route B (Anthropic) reports 30% remaining with the reset in two hours. Both are allowed for the coding role and the task fits both. B may run down to a 5% reserve because it resets soon. A keeps a 40% reserve because it has to last two more days.

| Moment | Router action | Guard |
|--------|---------------|-------|
| Admission | Prefer B for useful queued work | Never start busywork to consume quota |
| B reaches its reserve | Stop new B admissions and request a bounded checkpoint | The reserve covers review and wind-down cost |
| Safe transfer | Seal durable state and assign the next eligible work to A | Prove the old writer stopped, then move the lease |
| Clock passes B's reset time | Mark B reset-pending | Time alone does not prove the reset |
| Fresh observation confirms the reset | Restore the base order for new admissions | Recheck every window, including weekly |
| A is mid-attempt and healthy | Let it finish | A reset elsewhere never kills good work |

If the telemetry for B is stale or only the reset time is known, the percentage rule is unavailable for B. The user picks a fallback: a fixed launch and time allowance, a manual threshold, or waiting for fresh data. The UI states which rule is active.

## Draining and local finish

When a configured threshold is crossed, the controller stops new admissions on that window and lets bounded work finish. A client that supports live control can receive one wrap-up instruction for the active turn. The controller still waits for the terminal event and tool quiescence before it treats the work as stopped.

A one-shot client with closed input cannot be steered after launch, so it receives its stopping instructions up front. At the deadline the controller cancels it, and durable recovery works from the files it already wrote.

In cloud-first, local-finish mode, the local route takes only work it is qualified for. Inheriting task state does not inherit cloud capability. When the local route is not qualified for the remaining work, the controller splits the task at a validated boundary, chooses another approved route, or pauses.

## Displaying usage

Open Usage and capacity from the sidebar or find it in Search.

Provider cards use only retained observations. A unique provider-scoped weekly or five-hour reading gets a primary gauge. Other model and pool readings stay visible as auxiliary limits; a single model-scoped reading can occupy the center gauge. Ambiguous primary matches remain separate. No provider name or guessed entitlement chooses a slot. Route and account scope remain visible, and equal values alone cannot merge separate routes.

The Usage view has four regions:

- Allowance cards: reported windows with their own unit, scope, reset time, observation time, source and freshness. Missing, stale and reset-pending values stay labelled. Credits and context-token counts never become a subscription percentage.
- Controller activity: recorded attempts by route in this workspace. Active minutes are not measured; these counts do not describe account-wide usage.
- Local hardware: the configured route model and "No provider quota". Hardware measurements remain unavailable. Local setup separately lists observed model state.
- Credits: the dashboard reports unknown account credit balances. Using existing credits requires an explicit billing selection in preparation; a provider allowance grants no spending permission.
