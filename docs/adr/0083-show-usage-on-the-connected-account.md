# 0083. Show usage on the connected account

- Status: Proposed
- Date: 2026-12-16
- Amends: [ADR 0082](0082-read-the-grok-plan-as-a-preview.md) for the separate plan switch and [ADR 0076](0076-an-api-budget-stops-spend-where-i-set-it.md) for the half-width budget bar and estimates below a dollar

## Context

I could turn off the weekly reading with a Grok usage stop still in force. That left the stop without a figure to judge. Turning the reading back on inside the same minute left the card empty until the client could be asked again.

The rail has a second problem. Two subscriptions and a paid connection fit in Settings. They do not fit on one line in the sidebar.

## Decision

I make the plan read part of the Grok route. Connect, Check again, idle checks and the end of a turn share one attempt a minute per controller. I check a connected account after five idle minutes and at startup if the reading is overdue. That costs a client launch without a prompt. A missing reading gets another attempt after a minute. I keep the disclosure on the card because the method is undocumented. An older saved switch has no effect. Turning off credit spending still limits the choice of model.

I keep the two places in [ADR 0075](0075-a-second-subscription-account-per-provider.md). With more accounts I honor Show on rail first. Hide takes an account out of contention. Prefer gives it priority. Auto leaves the choice to the rail. For the remaining places I take accounts running a turn first. A tie goes to the subscriptions in order, then to API connections in the order I added them. I draw the chosen pair in that same account order.

Google and Grok count as the two sign-ins in the G row. OpenAI and Anthropic each have their own row. A single account takes the full width. A pair splits it evenly.

I can set a budget as low as one cent. Below a dollar I show estimates in cents, rounded down. A positive estimate below one cent reads `<$0.01`. The controller still counts the full estimate, even when free quota covers the turn.

## Consequences

If I run account 2 and an API turn together I see those two. If all three run I see the two subscriptions. An assignment by itself moves nothing. A finished turn gives up its priority even if it spent the most this month.

In a half cell I put the API label above the budget bar and the amount beside it. I keep the Usage tab in the same provider order. Each group lists the first sign-in, the second subscription and any API connections together. I put the shared monthly API total and cap below the groups because they cover more than one provider. The API spend card in Settings keeps each connection's monthly figure in view together with the shared cap. The rail can change what I see. It cannot change where a turn runs.
