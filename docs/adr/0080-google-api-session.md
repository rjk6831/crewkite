# 0080. Keep each Google project key in the Mac Keychain

- Status: Proposed
- Date: 2026-12-12

## Context

I can restart the controller several times while working on one thread. Asking for a project key each time puts it back on the clipboard. The decision that can cost me money is assigning the project to a thread or a role.

## Decision

I propose one exception to [ADR 0005](0005-official-clients-on-user-subscriptions.md). I enter a dedicated key once in a private terminal after reviewing the project terms. I allow free and paid projects where Google permits them. I count each metered turn at paid rates against my local budget, even if free quota covers it. The controller checks model access without a prompt. That check says nothing about the billing tier.

I use the packaged helper on Apple Silicon macOS under [ADR 0013](0013-macos-first-local-optional.md). It stores one Keychain item per connection. No file or database row holds the key. I leave this route unavailable when the helper is missing.

## Why

The subscription agent has no use for a project key. I send it in a header to one Google host and refuse redirects. Explicit assignment under [ADR 0056](0056-an-api-connection-spends-only-where-i-assign-it.md) and the budget in [ADR 0076](0076-an-api-budget-stops-spend-where-i-set-it.md) still govern each text turn. A subscription limit grants no permission to charge a project.

## Consequences

Keep connected starts on. Restart checks the saved key again before the connection can run. Disconnect drops the working copy and leaves the assignment in place. Forget removes the Keychain item and the assignment. If Keychain refuses removal, I keep the connection record so I can retry.

The terminal and controller handle the key in memory. I cannot protect it from another process running as me. My [signed Mac check](../releases.md#version-110-candidate) covered one Free Tier reply and the saved key through restart, Disconnect and Forget. Paid use remains untested.
