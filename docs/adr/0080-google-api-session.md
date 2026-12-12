# 0080. Keep a Google API key for one controller session

- Status: Proposed
- Date: 2026-12-12

## Context

The Google subscription agent owns its sign-in and its tools. I want a project to pay for a text answer without giving the subscription agent a project key. A subscription limit grants no permission to charge that project.

## Decision

I propose one exception to [ADR 0005](0005-official-clients-on-user-subscriptions.md). The terminal can pass a dedicated Google project key to the controller over its private socket. The controller keeps it in memory for one connection. It sends the key in a header to one Google host, checks the model without a prompt and makes one request per admitted turn. It refuses redirects.

I require a paid project. I confirm that choice myself. A successful model lookup proves access to metadata. It says nothing about the project's billing tier or remaining quota.

I keep explicit assignment from [ADR 0056](0056-an-api-connection-spends-only-where-i-assign-it.md) and the budget check from [ADR 0076](0076-an-api-budget-stops-spend-where-i-set-it.md). The subscription catalog stays separate. The API route has no tools and no native session.

## Why

A saved key would let the next controller spend on the project without a fresh choice. I accept entering it again. One text model gives me a price I can check. An answer the API cuts short can still cost money.

## Consequences

Disconnect and Forget drop the key. Restart keeps the assignments and requires a fresh key. The terminal and controller handle the value in memory. I cannot protect it from another process running as me or promise to erase every copy from memory.

I have tested the [Google API connection](../providers.md#google-api-connection) with offline replies. Live qualification is open.
