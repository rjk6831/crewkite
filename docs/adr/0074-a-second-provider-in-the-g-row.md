# 0074. A second provider in the G row

- Status: Proposed
- Date: 2026-12-07
- Updated: 2026-12-20, Grok is an ordinary provider with no Preview label or acknowledgment. 2026-12-26, three of the client's own settings no longer count in a thread

## Context

ADR 0053 draws providers as Google, OpenAI, Anthropic, Local. The roadmap called the G slot a choice of Google or Grok. I want both on one computer. Grok Build speaks the Agent Client Protocol over `grok agent stdio`, and the sign-in file lives at `~/.grok/auth.json` under the real home, the same way the Google client finds its own sign-in.

I reviewed xAI's terms on 13 December. Nothing in them forbids a third-party client that drives the official grok client on the user's own sign-in, and the client's agent mode guide names custom apps and ACP SDKs as its clients. The guide says nothing about the billing method. [ADR 0082](0082-read-the-grok-plan-as-a-preview.md) records what I found on 1.0.112.

The client's own `~/.grok/config.toml` still applies. Isolating that file would need a second home and a second sign-in. I am keeping the real home.

## Decision

- Grok is a fifth chat family, `xai`, and an ordinary provider. It is optional and stays off until I enable it in Settings. There is no Preview label and no separate acknowledgment: enabling it is enough. Google keeps its place.
- CrewKite looks on PATH and then in `~/.grok/bin`. It starts `grok agent stdio`. Version 1.0.106 rejects `--no-auto-update`. Connect records the digest and proof of the copy that passed. A changed copy has to pass again before it runs a turn.
- I use the sign-in the client offers, `grok.com` first and `cached_token` second. CrewKite never selects `xai.api_key`, reads the sign-in file or passes provider keys to the child.
- Allow credit spending starts off. With it off I take the model list from the client. A model outside that list stops before the prompt goes out.
- Builder turns run in the scratch copy. An automatic approval needs a matching permission and a one-time option. A move under Allow edits needs both ends in the copy. An unclear request goes to me. A read-only turn declines anything it cannot identify as a read or a search.
- The client supplies the weekly balance over ACP. [ADR 0083](0083-show-usage-on-the-connected-account.md) covers automatic reads and which two accounts fit on the rail.

## Why

The G slot was always where Grok belonged. I can run Google and Grok side by side. A Google project key adds a third way to run work in that row. At the narrowest width I have 161 pixels. Two halves leave 76 pixels each after the gap. A third would leave little more than the letter and the number.

The first version of this record called the route a Preview behind a one-time acknowledgment, because the terms review was still open. The review found nothing that forbids this kind of client, so I treat Grok like the other providers. The safeguards that come from how CrewKite runs the client stay: the client's own sign-in only, never `xai.api_key`, the environment whitelist that keeps provider keys out of the child, the digest check on the copy that runs, and credit spending off by default.

A weekly reading tells me how much of the plan is left. It tells me nothing about a prepaid credit balance. I keep the spending decision separate.

## Consequences

- A home with Grok off keeps the same four rows. A home with both sign-ins gets two half-width cells in the G row by default.
- When a weekly reading expires or the client gives no usable answer, I can still see what the turns cost. A usage stop has no percentage to judge and pauses ([ADR 0069](0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md)).
- A saved setup from an older build may still carry the acknowledgment flag. It is accepted and ignored, and the next switch change drops it.
- Recipes that name Grok no longer wait on an acknowledgment. They wait only on Connect and a listed model, like the other providers.
- Live qualification on macOS and Linux is still to do, as it is for any provider route. A working handshake proves only that the client answered.

## Amendment, 2026-12-26

I keep the real home, and my `~/.grok/config.toml` still applies. Three of its settings no longer count in a thread, because each took a decision away from CrewKite. `permission_mode = "always-approve"` answered every question before CrewKite saw it, on reviews too. `use_leader` handed the turn to a shared process with settings of its own. `[folder_trust] enabled = false` let a hook or a server start from the scratch copy, where a model may have written it. CrewKite now starts the client with `--permission-mode default`, `--no-leader` and `GROK_FOLDER_TRUST=1`. A thread on Allow all still runs without stopping for me, since CrewKite gives the answers.

I tried this offline with Grok 1.0.90, 1.0.106, 1.0.116 and 1.0.120 on Linux and a pretend model. My own allow rules still count. I found no setting that leaves them out, and a deny rule on commands would also stop `git diff` and the other plain reads a review needs.
