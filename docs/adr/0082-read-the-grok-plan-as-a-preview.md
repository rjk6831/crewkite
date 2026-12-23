# 0082. Read the Grok plan from the client, and count every Grok turn

- Status: Accepted
- Date: 2026-12-14
- Amends: [ADR 0069](0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md) for Grok
- Updated: 2026-12-20, the Preview label is dropped. Grok is an ordinary provider ([ADR 0074](0074-a-second-provider-in-the-g-row.md)), and the card keeps the note that the method is undocumented.

## Context

[ADR 0069](0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md) lets a usage stop and the forecast use only what a provider reports. For Grok that was nothing. `grok usage` on the `grok agent stdio` route exits 1 and points to `/usage` inside grok, so the rail showed a dash and a usage stop on Grok paused with no reading to judge.

On 13 December I probed grok 1.0.112 over ACP on my own signed-in Mac. The client answers an ACP extension method, `_x.ai/billing`, before or after authenticate. Its reply carries `config.creditUsagePercent` and `config.currentPeriod` with a start and an end, the same weekly figure `/usage` shows in the TUI. The client guide does not document the method. Each `session/prompt` result also carries `_meta.usage` with the billed tokens, the time the model ran and `costUsdTicks`, where 1e10 ticks is one dollar. The top-level `_meta.totalTokens` is the context size.

I read the published terms on 13 December. xAI's terms, section 3, say the service "may include, be integrated with, or allow access to third-party software, products, or services that are subject to their own terms." The Acceptable Use Policy forbids "Accessing the Services through unauthorized automated or non-human means, through a bot, script, or otherwise." The client's own agent mode guide (`15-agent-mode.md`, lines 3 and 55) names "custom apps", "custom tools" and "ACP SDKs" as clients. No clause names `_x.ai/billing`.

## Decision

I ship the plan reading in 1.1.0 as a Preview behind a Read plan usage switch on the Grok card. The switch defaults on.

CrewKite asks the official grok client, over the ACP session it already runs, for `_x.ai/billing` on Connect and after a Grok turn, at most once a minute. It never touches the Grok credential, never reads `~/.grok/auth.json` and never calls an xAI endpoint itself. The client makes its own request on its own sign-in, the way `/usage` does.

The reply is parsed strictly. Percent left is 100 minus `creditUsagePercent`, and the reset is the end of the current period. A reading feeds the rail gauge, the card, the usage stop and the forecast as one weekly window, the same way a reading from another provider does.

When the call fails, answers -32601, or answers in a shape I do not know, the reading is cleared with no error line. Grok then shows what CrewKite counted itself. Turning the switch off clears the reading the same way.

Token counting is always on. Each finished turn records the billed tokens from `_meta.usage.totalTokens`, the time it ran and its cost. The rail row says the tokens for today, such as `41k tok today`, and its tip adds the turns and the dollars for today and for the last turn. Percent appears only on the plan reading. Consumption shows in tokens and dollars and never as a percent bar.

## Why

The plan figure is the one I need to stop a crew before it spends the week. The client already shows it to me in the TUI on the same sign-in, and agent mode names custom apps and ACP SDKs as its clients. Asking the client over the session I already open is the narrowest way to read it. Calling an xAI endpoint with the credential would read the same figure and is the route the terms and my own rules rule out.

I considered shipping token counts alone until xAI documents the method. That leaves the usage stop with nothing to judge on Grok, which is the gap ADR 0069 left. I also considered reading `grok usage --json` from a shell. It exits 1 on this route.

## Consequences

The method is undocumented, so a client update can rename or drop it. The strict parse and the silent fallback keep that from breaking a turn, and the note on the card keeps it honest in the app. A reading is at most a minute old after a turn, and a usage stop can judge on a reading that old.

A cost per turn is what the client reports. CrewKite does not price tokens itself.

The turn counts stay on the device in the Grok setup row, kept for 7 days.

If xAI publishes a usage route for third-party clients, or says this one is not for them, I replace this record.
