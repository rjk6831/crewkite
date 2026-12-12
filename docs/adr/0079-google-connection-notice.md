# 0079. Show the Google account notice at Connect

- Status: Proposed
- Date: 2026-12-12

## Context

I required a separate acknowledgement because I read Google's earlier guidance as excluding third-party access through the client login. The [terms I read on 12 December 2026](../providers.md#google-and-your-account) now expressly allow a third-party ACP interface to the unmodified agent. Neither the terms nor the FAQ gives a revision date.

## Decision

I would amend how I apply [ADR 0002](0002-authority-in-deterministic-code.md), [ADR 0005](0005-official-clients-on-user-subscriptions.md) and [ADR 0009](0009-native-client-trust-profile.md) to Google. Keep explicit Connect as the decision to run the official client. Show the account restrictions there and retire the acknowledgement command described in proposed ADR 0049. A recipe checks the connection and model without checking an acknowledgement.

## Why

The controller can check the client it starts. A checkbox tells me nothing about the binary or who uses the account. Google keeps the sign-in and runs the tools. Each prompt delegates a task to the agent. A direct model connection would need a separate decision.

## Consequences

An existing home can keep its acknowledgement. It grants no authority and its age blocks no work. A new home still needs Connect before automatic setup or quota reads. I keep verification of the client and the existing limits on unattended work. If Google changes the terms again, I need to review the route again.
