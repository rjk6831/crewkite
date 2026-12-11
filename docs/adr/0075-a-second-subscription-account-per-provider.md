# 0075. A second subscription account per provider

- Status: Accepted
- Date: 2026-12-11

## Context

People who tried CrewKite early told me on social media that this was a gap. Many of them do not subscribe to OpenAI, Anthropic and Google all at once. Some hold two Claude subscriptions or two ChatGPT subscriptions, and they want one tool that steers work across both inside each provider's terms. I support two accounts per provider at this stage because of that demand, and because staying inside the terms by hand is hard. For now I hold two paid accounts with OpenAI and two with Anthropic for development and testing only.

Both providers document keeping two sign-ins on one machine. Anthropic's client keeps each sign-in in its own configuration folder. OpenAI's own apps keep two accounts signed in and say each account keeps its own plan.

Both providers also bar getting around a rate limit. Neither has ruled on a program that moves a job from a capped account to the same person's second account. OpenAI's guidance for its plan-usage program is to pause on a plan limit and never switch the request to another billing path on its own.

[ADR 0056](0056-an-api-connection-spends-only-where-i-assign-it.md) already runs each API connection in a client profile of its own, binds it to a route and keeps it out of every automatic move. A second subscription sign-in fits the same record.

## Decision

This record amends the scope of ADR 0056 the way that record amended [ADR 0005](0005-official-clients-on-user-subscriptions.md), and leaves its text as it is.

- A second account is a connection with billing mode `subscription`, the native client backend and an owned profile. Only OpenAI and Anthropic take one, and each takes at most one. The provider's first sign-in stays the family's own route with no record, so every stored thread, grant and receipt reads as before.
- Each account signs in through the unmodified client's own flow in its own folder. OpenAI runs the app server's sign-in in the connection's profile. Anthropic gets one line for my terminal with `CLAUDE_CONFIG_DIR` set to the profile and no flag that picks a sign-in method. CrewKite holds no token.
- A subscription connection admits a turn only when its client reports a subscription sign-in, and a turn stops before sending when it reports an API key. When both accounts of a provider report an identity and they match, Connect is refused.
- An account set is one OpenAI account and one Anthropic account. Set 1 is the two first sign-ins and set 2 is the two second accounts. A provider with one account lends it to both sets. Google, Grok and Local belong to both.
- A thread runs on one set. It resolves exactly one account per provider: the one in its set, or one I assigned by hand. Ranking sees one account per provider and never an API connection.
- Automatic handoff across providers stays as shipped, inside the thread's set. A limit, a credit pause, a usage stop and the plan's handoff rule never land on the sibling of an account the thread has run on, directly or through another provider.
- When every provider in the set is capped, the thread pauses with its checkpoint. A card offers Continue on set 2, Wait for reset and Choose a provider by hand. Only my click moves the thread to the other set, and it starts a fresh session from the tagged brief of [ADR 0068](0068-the-handoff-brief-says-where-each-item-came-from.md). Only a subscription cap offers it.
- A new thread starts on set 1. Balancing new threads across sets is a preference in Settings, off by default. With it on, a new thread starts on the set whose tightest window has more room.
- A turn never moves between accounts while it runs. One turn per route runs at a time, so two accounts of one provider can run side by side in different threads.
- Each account reads its own usage and keeps its own credit switch, off by default as in [ADR 0052](0052-credit-spending-is-a-per-provider-switch-that-defaults-off.md). The usage stop of [ADR 0069](0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md) reads the resolved account's windows. No figure sums or averages two accounts.
- Grants, sign-out drops and launch checks of [ADR 0067](0067-allow-for-this-thread-stays-with-the-provider-and-sign-in-it-was-given-on.md) apply to the second account as a route.
- The rail keeps four rows in the order of [ADR 0053](0053-providers-read-in-goal-order.md). A row with two accounts draws two half-width cells, the rule [ADR 0074](0074-a-second-provider-in-the-g-row.md) set for the G row. An API cell shows spend and never a percent. This replaces the line in ADR 0056 that draws spend lines under a row.
- Both second accounts carry a Preview badge until a live acceptance run has signed in to each.

## Why

Each provider's terms protect that provider's own limit. Moving from OpenAI to Anthropic leaves the OpenAI account capped and buys no more OpenAI. Moving from OpenAI 1 to OpenAI 2 because of the cap gets more of the same service than the capped account allows. When I make that move it is the account switch both providers ship in their own apps. When software makes it, both terms' limit clauses apply most directly, so I leave it to my click. A chain through another provider ends on the same hop, so it is blocked the same way.

Account sets keep most of the value without that hop. With balancing on, I spread work over both accounts before any cap, each thread keeps its automatic chain across providers, and the one step that needs me is changing sets.

I ruled out a standing opt-in rule that continues on the sibling account by itself. It is the same act on the account, and a product whose default rotates accounts on caps invites action against the product. The pause sits behind one function, so such a rule is a small change if a provider clears it.

I ruled out one combined percent. Two plans with different windows have no honest sum.

## Consequences

- The connection record gains Show on rail, and assignments are kept per thread, role and family, so a thread can hold one account choice for each provider.
- A 1.0.0 home reads with no change to its data. Its threads are on set 1.
- Continue names a set, since it moves every provider of the thread at once. A plan's slices run on their thread's set, and a recipe names the set its thread runs on.
- Two paid accounts on one device carry my own risk under each provider's terms. OpenAI limits paid accounts per device and does not publish the number. The provider's own words show when it refuses.
- Live checks are still to do: that each Anthropic folder keeps its own Keychain entry, and whether a keyless Console sign-in signs out every claude.ai login on the machine.
