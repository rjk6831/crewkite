# 0079. Drop the Google opt-in now that the terms allow ACP

- Status: Accepted
- Date: 2026-12-12

## Context

Sometimes a ToS update goes your way. I added a separate Google acknowledgement because I read Google's earlier guidance as ruling out third-party access through the client login. The terms I read on 12 December 2026 now expressly allow a third-party interface over ACP to the unmodified agent. Neither the terms nor the FAQ carries a revision date.

## Decision

I remove the opt-in. Connect stays as my one choice to run Google's official client, the same as every other provider, and the card shows Google's account rules there. I retire the acknowledgement command from proposed ADR 0049. This amends how I apply ADRs 0002, 0005 and 0009 to Google.

## Why

The controller can verify the client it starts. A checkbox tells me nothing about the binary or who uses the account. Google keeps the sign-in and runs the tools, and each prompt hands a task to its agent. A direct model connection is a separate decision.

## Consequences

An existing acknowledgement stays on disk, grants nothing and blocks nothing. A new setup still needs Connect before setup or quota reads run. Client verification and the limits on unattended work stay. If Google changes its terms again, I review this again.
