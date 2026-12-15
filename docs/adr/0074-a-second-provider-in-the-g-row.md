# 0074. A second provider in the G row

- Status: Proposed
- Date: 2026-12-07

## Context

ADR 0053 draws providers as Google, OpenAI, Anthropic, Local. The roadmap called the G slot a choice of Google or Grok. I want both on one computer. Grok Build speaks the Agent Client Protocol over `grok agent stdio`, and the sign-in file lives at `~/.grok/auth.json` under the real home, the same way the Google client finds its own sign-in.

I reviewed xAI's terms on 13 December. The client guide describes ACP clients. It says nothing about the billing method. [ADR 0082](0082-read-the-grok-plan-as-a-preview.md) records what I found on 1.0.112. Platform qualification is still open.

The client's own `~/.grok/config.toml` still applies. Isolating that file would need a second home and a second sign-in. I am keeping the real home for the Preview.

## Decision

- Grok is a fifth chat family, `xai`. It stays off until I enable it and acknowledge the Preview. Google keeps its place.
- CrewKite looks on PATH and then in `~/.grok/bin`. It starts `grok agent stdio`. Version 1.0.106 rejects `--no-auto-update`. Connect records the digest and proof of the copy that passed. A changed copy has to pass again before it runs a turn.
- I use the sign-in the client offers, `grok.com` first and `cached_token` second. CrewKite never selects `xai.api_key`, reads the sign-in file or passes provider keys to the child.
- Allow credit spending starts off. With it off I take the model list from the client. A model outside that list stops before the prompt goes out.
- Builder turns run in the scratch copy. An automatic approval needs a matching permission and a one-time option. A move under Allow edits needs both ends in the copy. An unclear request goes to me. A read-only turn declines anything it cannot identify as a read or a search.
- The client supplies the weekly balance over ACP. [ADR 0083](0083-show-usage-on-the-connected-account.md) covers automatic reads and which two accounts fit on the rail.

## Why

The G slot was always where Grok belonged. I can run Google and Grok side by side. A Google project key adds a third way to run work in that row. At the narrowest width I have 161 pixels. Two halves leave 76 pixels each after the gap. A third would leave little more than the letter and the number.

A weekly reading tells me how much of the plan is left. It tells me nothing about a prepaid credit balance. I keep the spending decision separate.

## Consequences

- A home with Grok off keeps the same four rows. A home with both sign-ins gets two half-width cells in the G row by default.
- When a weekly reading expires or the client gives no usable answer, I can still see what the turns cost. A usage stop has no percentage to judge and pauses ([ADR 0069](0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md)).
- The Preview still needs qualification on macOS and Linux. A working handshake proves only that the client answered.
