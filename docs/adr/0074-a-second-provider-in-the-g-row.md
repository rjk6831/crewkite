# 0074. A second provider in the G row

- Status: Proposed
- Date: 2026-12-07

## Context

ADR 0053 draws providers as Google, OpenAI, Anthropic, Local. The roadmap called the G slot a choice of Google or Grok. I want both on one computer. Grok Build speaks the Agent Client Protocol over `grok agent stdio`, and the sign-in file lives at `~/.grok/auth.json` under the real home, the same way the Google client finds its own sign-in.

xAI's terms for a third-party client are not decided here. Until a dated review and a qualification run on macOS and Linux exist, the route is a preview.

The client's own `~/.grok/config.toml` still applies. Isolating that file would need a second home and a second sign-in. I am not doing that in the preview.

## Decision

- Grok is a fifth chat family, `xai`, stored after the existing four. The rail draws it after Google. It is off until I enable it and acknowledge the preview, so a home that never enables it keeps the four rows it has today.
- CrewKite starts `grok agent stdio`. It authenticates with `cached_token` only. It never selects `xai.api_key`, and it never passes a flag that skips permission prompts. Grok 1.0.106 on a Mac rejects `--no-auto-update`, so that flag is not part of the launch.
- The child environment is the ACP whitelist. `HOME` is the real home. Provider keys, including `XAI_API_KEY` and `GROK_*`, do not cross. CrewKite does not read or copy `~/.grok/auth.json`.
- Allow credit spending defaults off. With it off, a model that is not on the included list is refused before launch. Unknown models count as not included.
- On launch and after each turn, CrewKite runs `grok usage --json` on the checked grok binary, with no model call. The command is listed in the CLI's own help. The page at docs.grok.com does not list it. The plan limit needs Grok's background service. On grok 1.0.106, signed in, with no background service running, the command exits 1 and the row says usage is not reported. When the CLI does print a reading, the rail, the usage screen and the Grok card show one weekly bar and its reset. The JSON field names and the unit of `usedPercent` stay unconfirmed until that reading arrives.
- Connect saves the digest and the proof id of the copy that passed. Each turn compares the grok on PATH with that digest. A changed grok, including one an update replaced, is checked again before it runs. A failed check is named, and that file does not run.
- A builder turn starts only when a session reply proves a mode that asks before edits. Grok 1.0.106 returns an empty mode list from initialize and from session/new, so that proof is absent and turns stay read-only.
- When Google and Grok are both connected, the rail draws them as two half-width cells in one row. Otherwise each keeps a full row. The pair is as tall as the taller cell.

## Why

The G slot was always where Grok belonged. Keeping Google and adding Grok means I can use both accounts. The preview label is the honest one while the terms review and the qualification runs are still open.

Credit spending defaults off because a model outside the included list can bill prepaid credit, and CrewKite cannot read a Grok balance. A usage stop with no current Grok reading pauses, which is the rule in ADR 0069. A current weekly reading is percent left: at or below the line the stop pauses, and above the line the turn can start.

Builder turns stay closed until the client proves it will ask. I will not guess a flag for that.

## Consequences

- Settings has a Grok card with a Preview badge, an enable switch, Connect Grok, and the credit switch.
- Recipes that name Grok wait on the preview acknowledgment, the same way Google waits on its terms.
- The half-width pair is one commit. Reverting it leaves Grok as its own full-width row.
- A dated terms review, a tested client build, and qualification on macOS and Linux are still to do. None of those are decided by this record.
