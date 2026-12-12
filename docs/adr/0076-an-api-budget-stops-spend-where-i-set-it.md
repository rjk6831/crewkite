# 0076. An API budget stops spend where I set it

- Status: Accepted
- Date: 2026-12-11

## Context

[ADR 0056](0056-an-api-connection-spends-only-where-i-assign-it.md) lets an API connection bill the thread or the crew role I assign it to. Each turn records what it cost, reported, estimated or unreported, and the rail shows the sum. Nothing stops the spend. A long plan on an API key overnight spends what it spends, and the first I hear of it is the provider's invoice.

My other money has a brake. A subscription stops at its provider's limits. Credits past the allowance stop at a switch that defaults off ([ADR 0052](0052-credit-spending-is-a-per-provider-switch-that-defaults-off.md)). An API key has none inside CrewKite.

Providers offer spend limits of their own on an API account. They cover the whole account, other tools included, and they live in a console CrewKite does not touch. Reading or setting one would need the key or an admin API, and CrewKite holds no key.

## Decision

- A budget belongs to one API connection, in US dollars, per calendar month. The month is the calendar month in the controller's own time zone, read once when it starts, which is my local time on my own computer. No budget is a valid state and the default. I set, change and clear it on the connection's card in Settings or with `crewkite connections budget`. CrewKite never reads or sets a limit at the provider.
- One optional cap covers every API connection together. It sits in one place in Settings, beside the API connections, and in `crewkite connections cap`. Every admission checks it together with the connection's own budget. When both are used up, the connection's own budget is the reason given.
- Spend counts what the client reported for each turn plus any estimate, in full. A turn that reported nothing counts as nothing, and so does an amount in another currency, which shows as unreported. Reported, estimated and unreported still keep their own words on the card and in the hover.
- Each API turn's spend goes into a ledger row when the turn settles, with the time it ended. The row has no tie to its thread or its connection, so deleting a thread or forgetting a connection never frees room under a budget or the cap. The cap counts turns on connections I have since forgotten.
- At 100 percent of the connection's budget or of the cap, the next turn on that connection is refused before it is sent, with the reason `budget-reached` or `budget-cap-reached`. The check runs at admission and again right before the adapter sends, with the readiness checks of ADR 0056. The thread shows a card with Raise budget, Wait for next month and Choose a provider by hand. Raise budget saves an amount above both the limit and the month's spend in place. Wait for next month says the date the month starts again and does nothing else. A turn refused at the second check fails unsent as a usage limit, with a stop reason that is no limit, so nothing hands it on.
- A queued message the budget refuses pauses the thread's queue. After a raise or at the new month, nothing queued starts until I choose Send now.
- A plan slice is held when a crew member that would take it before any member that can run is on a connection out of budget, or past the cap. It gets the budget line and the three choices. No other crew member takes it on its own, and the handoff rule does not move it. The crew members that can run stay on the plan card as choices.
- A running turn is never cut off. It finishes, and its cost counts. Lowering a budget below what the month already spent stops nothing that runs.
- Nothing moves on its own. No automatic handoff, credit rule or plan handoff rule moves work off a connection out of budget. Only my choice on the card does.
- At 80 percent of the budget or of the cap, the connection's rail cell and its budget line in Settings turn amber. At 100 percent they turn red.
- The rail's API cell draws this month. With a budget it shows a bar filled with spend over budget and `$12.40 / $50`. With none it shows `$12.40` and no bar. An estimate alone reads in whole dollars, `~$12`. Turns that reported nothing read as their count, `3 turns`, and the hover and the accessible name say the spend was not reported by the client. The hover and the accessible name say API billing even when the connection has a label of mine. The cell never shows a percent of an allowance and never adds to a subscription. A half cell keeps the API tag and leaves the bar out, keeps the same order of forms, and drops the cents, then the spaces, then the budget, before it truncates.
- A read with `--json` prints the ReadConnections result line, whose `budgets` holds the month, its zone, each budget, the cap and this month's spend.
- This record amends nothing in ADR 0056. An API connection still spends only where I assign it and never receives an automatic move.

## Why

I count estimates in full. An estimate can run high, and then a turn is refused that would have fit. The other error is a turn that runs past the budget on money nobody counted. A wrong refusal costs me a click on Raise budget. A wrong admission costs money I said I would not spend.

A turn the client did not price counts as nothing because any price I put on it would be a guess, and [ADR 0069](0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md) rules out guessed numbers. The cell shows how many such turns ran, so a client that reports nothing is visible on the rail and in Settings. A budget on that connection protects nothing.

I ruled out cutting a running turn, for the reason ADR 0069 gives for usage stops. A turn stopped mid-edit leaves a half-written copy and a tool call in flight. One turn past the line is a cost I can state.

The ledger exists because a month summed from the turn records loses a turn when its thread is deleted, and the read leaves out a forgotten connection. Either one would hand back room under a budget for money already spent.

I chose my own time zone for the month. A budget is something I set and watch, and its month should turn over at my midnight. Seven hours east of UTC, a UTC month would start at seven in the morning. A provider's invoice can follow another zone, so near the turn of a month the two can disagree by a few hours. I accept that.

Wait for next month starts nothing at the new month. A send that fires at midnight on the first is a bill nobody watched, which is the thing a budget exists to stop.

I ruled out a budget per thread or per role. Money is paid per key, and the connection is the key. The cap covers the case where several keys bill the same person.

## Consequences

- A connection can end a month up to one turn past for each turn running on it when the budget is crossed, and the cap the same across every API connection. The budget field's hint says a running turn finishes.
- A connection whose client reports no cost spends with no brake. Its turn count shows on the rail.
- An estimate from an old price table can stop a connection early.
- A held slice stops the plan when its turn comes, the way a slice with no model to run on does, and the plan's stop line repeats the budget line. The plan waits for me.
- After travel, the month follows the new zone at the next restart.
- The counting rule lives in the controller and in the window, which draws the bar. It belongs in the shared contracts, and moves there with the next contract change.
