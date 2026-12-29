# Architecture decision records

Each record states one decision, the context that forced it, why I chose it and what it costs. I write them in first person because I make and own these calls. A decision changes only through a new record or a dated amendment to an existing one, with the evidence that justified the change.

| ADR | Decision | Status |
|-----|----------|--------|
| [0001](0001-coding-workspace-for-daily-projects.md) | Build a coding workspace for my daily projects | Accepted |
| [0002](0002-authority-in-deterministic-code.md) | Keep authority in deterministic code | Accepted |
| [0003](0003-typescript-electron-node-controller.md) | Use TypeScript, React and Electron with a separate Node controller | Accepted |
| [0004](0004-sqlite-state-and-immutable-artifacts.md) | Store control state in SQLite and artifacts as immutable files | Accepted |
| [0005](0005-official-clients-on-user-subscriptions.md) | Connect only through official clients on the user's own subscriptions | Accepted |
| [0006](0006-route-by-allowance-and-reset-windows.md) | Route work by remaining allowance and reset windows | Accepted |
| [0007](0007-recover-from-durable-facts.md) | Recover tasks from durable facts, without a final model summary | Accepted |
| [0008](0008-isolated-writers-local-branch-acceptance.md) | Isolate writers and accept results as new local branches | Accepted |
| [0009](0009-native-client-trust-profile.md) | Trust official clients natively in the first release | Accepted |
| [0010](0010-independent-authority-quality-effects.md) | Separate authority, quality and effects in task policy | Accepted |
| [0011](0011-finite-review-methods.md) | Run review methods as finite jobs with credit | Accepted |
| [0012](0012-milestones-d0-to-d3.md) | Deliver in milestones D0 through D3 with a minimum core | Accepted |
| [0013](0013-macos-first-local-optional.md) | Start on Apple Silicon macOS with local inference optional | Accepted, amended 2026-10-31 for the Linux preview |
| [0014](0014-stable-build-controls-candidate.md) | Develop CrewKite with a stable build that controls a candidate build | Accepted |
| [0015](0015-neutral-public-history.md) | Keep public history neutral and the working record private | Accepted |
| [0016](0016-reuse-with-provenance.md) | Reuse open source only with recorded provenance | Accepted |
| [0017](0017-tests-protect-stated-claims.md) | Write tests that each protect a stated claim | Accepted |
| [0018](0018-apache-2-license.md) | License CrewKite under Apache 2.0 | Accepted |
| [0019](0019-transport-seam-for-team-and-remote.md) | Defer team, remote and hosted features behind a transport seam | Accepted |
| [0020](0020-profiles-resolve-to-finite-gates.md) | Resolve profiles to finite effect gates and bounded reviews | Proposed |
| [0021](0021-explicit-route-order-and-review-floors.md) | Resolve explicit route order and minimum review methods | Proposed |
| [0022](0022-attested-billing-for-supervised-pilots.md) | Separate observed billing facts from supervised pilot attestations | Proposed |
| [0023](0023-qualify-provider-eligibility-before-release.md) | Qualify provider eligibility before release | Proposed |
| [0024](0024-integrate-google-through-its-published-acp-agent.md) | Integrate Google through its published ACP agent | Proposed |
| [0025](0025-use-an-explicit-memory-only-local-credential.md) | Use an explicit memory-only Local connection credential | Proposed |
| [0026](0026-bind-combined-acceptance-to-checked-origins.md) | Bind combined acceptance to checked contributor origins | Proposed |
| [0027](0027-page-large-data-without-project-size-ceilings.md) | Page large data without aggregate project-size ceilings | Proposed |
| [0028](0028-journal-project-commands-and-remote-effects.md) | Journal project commands and remote effects | Proposed |
| [0029](0029-native-repository-context-and-handoff.md) | Own repository context and handoff in the controller | Proposed |
| [0036](0036-the-chat-thread-is-the-product-center.md) | Make the chat thread the product center | Proposed |
| [0037](0037-push-and-pull-requests-from-the-changes-tab.md) | Push and open pull requests from the Changes tab | Proposed |
| [0038](0038-crew-and-flight-modes.md) | Run a crew in a thread, with flight modes and four handoff modes | Accepted |
| [0039](0039-attachments-follow-each-client.md) | Send each attached file the way its client takes it | Accepted |
| [0040](0040-accept-from-the-thread-base.md) | Accept from the thread's base, whatever HEAD is | Accepted |
| [0041](0041-installed-distribution.md) | Keep installed application files separate from workspace state | Proposed |
| [0042](0042-the-thread-is-the-source-of-truth-for-every-family.md) | Make the thread the source of truth for every family | Proposed |
| [0043](0043-remember-the-local-token-on-this-device.md) | Remember the Local token on this device | Accepted |
| [0044](0044-thread-tools-over-one-controller-owned-mcp-server.md) | Thread tools over one controller-owned MCP server | Proposed |
| [0045](0045-the-orchestrator-proposes-and-the-controller-assigns.md) | The orchestrator proposes and the controller assigns | Proposed |
| [0046](0046-the-persons-servers-join-a-thread-only-by-the-controllers-config.md) | The person's servers join a thread only by the controller's config | Proposed |
| [0047](0047-extensions-attach-through-one-versioned-seam.md) | Extensions attach through one versioned seam and receive no authority by default | Proposed |
| [0048](0048-restricted-reads-through-a-named-permission-profile.md) | Restricted reads through a named permission profile, proven by the reply | Proposed |
| [0049](0049-provider-setup-sends-again-without-receipt-replay.md) | Provider setup sends again without receipt replay | Proposed |
| [0050](0050-a-side-question-runs-beside-the-active-turn.md) | A side question runs beside the active turn | Proposed |
| [0051](0051-own-openai-client-home-and-explicit-connect.md) | The OpenAI client runs in a home of its own, and every provider connects explicitly | Proposed |
| [0052](0052-credit-spending-is-a-per-provider-switch-that-defaults-off.md) | Credit spending is a per-provider switch that defaults off | Proposed |
| [0053](0053-providers-read-in-goal-order.md) | Providers read in GOAL order | Proposed |
| [0054](0054-release-a-google-metadata-hold-once-its-owner-is-proven-gone.md) | Release a Google metadata hold once its owner is proven gone | Proposed |
| [0055](0055-a-project-design-system-is-one-file-in-the-w3c-tokens-format.md) | A project's design system is one file in the W3C design tokens format where it fits | Proposed |
| [0056](0056-an-api-connection-spends-only-where-i-assign-it.md) | An API connection spends only for the thread or role I assign it to | Proposed |
| [0057](0057-a-recipe-is-one-file-and-only-a-saved-version-runs.md) | A recipe is one file in the project, and only a version I saved runs | Proposed |
| [0058](0058-a-schedule-cannot-be-saved-without-a-budget.md) | A schedule cannot be saved without a budget | Proposed |
| [0059](0059-results-stay-on-the-device.md) | Results stay on the device | Proposed |
| [0060](0060-a-recipe-changes-from-results-only-through-a-proposal-i-approve.md) | A recipe changes from results only through a proposal I approve and can revert | Proposed |
| [0061](0061-run-the-newest-verified-client-copy.md) | Run the newest verified copy of each provider's client | Proposed |
| [0062](0062-a-recipe-graph-is-data-the-runner-obeys.md) | A recipe graph is data the runner obeys | Proposed |
| [0063](0063-design-tokens-have-references-modes-and-an-enforcement-mode.md) | Design tokens have references, modes and an enforcement mode | Proposed |
| [0064](0064-a-chat-threads-effects-and-webhook-posts-have-a-ledger-row.md) | A chat thread's effects and webhook posts have a ledger row | Proposed |
| [0065](0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md) | The controller picks each plan's graph from a locked catalog | Proposed |
| [0066](0066-a-slice-merges-only-on-its-declared-checks-and-its-recorded-base.md) | A slice merges only on its declared checks and its recorded base | Proposed |
| [0067](0067-allow-for-this-thread-stays-with-the-provider-and-sign-in-it-was-given-on.md) | Allow for this thread stays with the provider and sign-in it was given on | Proposed |
| [0068](0068-the-handoff-brief-says-where-each-item-came-from.md) | The handoff brief says where each item came from | Proposed |
| [0069](0069-a-usage-stop-and-a-forecast-use-only-what-providers-report.md) | A usage stop and a forecast use only what providers report | Proposed |
| [0070](0070-a-side-question-stays-in-place-and-fits-its-models-window.md) | A side question stays in place and fits its model's window | Proposed |
| [0071](0071-turn-commands-keep-no-receipt-and-delete-clears-what-only-a-copy-held.md) | Turn commands keep no receipt, and delete clears what only a scratch copy held | Proposed |
| [0072](0072-writers-run-the-client-copy-chat-runs.md) | Writers run the client copy chat runs, and the card can fetch one with no copy on the device | Proposed |
| [0073](0073-verify-slice-syntax-before-replay.md) | Check slice syntax before replay | Proposed |
| [0074](0074-a-second-provider-in-the-g-row.md) | Add Grok as a second provider in the G row | Proposed |
| [0075](0075-a-second-subscription-account-per-provider.md) | Allow a second subscription account for OpenAI and Anthropic, moved between only by my click | Accepted |
| [0076](0076-an-api-budget-stops-spend-where-i-set-it.md) | An API budget stops spend where I set it | Accepted |
| [0077](0077-a-plan-lane-can-run-on-its-own-account-set.md) | Let a plan lane run on its own account set, chosen on the plan card before Run | Accepted |
| [0078](0078-a-selection-names-the-bytes-it-pointed-at.md) | A selection in a message names the bytes it pointed at, by hash and range | Proposed |
| [0079](0079-google-connection-notice.md) | Drop the Google opt-in now that the terms allow ACP | Accepted |
| [0080](0080-google-api-session.md) | Keep each Google project key in the Mac Keychain | Proposed |
| [0081](0081-review-the-merged-plan.md) | Review the merged plan before the crew finishes | Proposed |
| [0082](0082-read-the-grok-plan-as-a-preview.md) | Read the Grok plan from the client, and count every Grok turn | Accepted |
| [0083](0083-show-usage-on-the-connected-account.md) | Show usage on the connected account | Proposed |
| [0084](0084-a-thread-keeps-the-account-it-has-used.md) | Keep the account a thread has used on each provider | Proposed |
| [0085](0085-windows-enforces-the-same-ownership.md) | Windows enforces the same ownership through its own mechanisms | Proposed |
| [0086](0086-a-review-under-allow-all-reads-installed-packages.md) | Let a review under Allow all read installed packages | Proposed |
| [0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) | Land a change without me only inside rules I saved | Proposed |
| [0088](0088-captain-answers-from-a-board-and-waits-for-a-click.md) | Captain answers from a board and waits for a click | Proposed |
| [0089](0089-a-step-a-limit-cut-short-moves-to-the-next-provider.md) | Move a step a limit cut short to the next provider | Proposed |
| [0090](0090-refuse-at-once-while-nobody-is-here.md) | Refuse at once while nobody is here | Proposed |
| [0091](0091-run-the-nights-programs-in-one-sandbox.md) | Run the night's programs in one sandbox | Proposed |
| [0092](0092-changes-of-a-project-merge-one-at-a-time.md) | The changes of a project merge one at a time | Proposed |
| [0093](0093-one-pass-lets-changes-land-for-one-night.md) | One pass lets changes land for one night | Proposed |
| [0094](0094-take-a-bad-merge-back-at-night.md) | A night pass lets CrewKite take its own bad merge back | Proposed |
| [0095](0095-a-new-package-lands-when-github-knows-no-hole-in-it.md) | A new package lands when GitHub knows no hole in it | Proposed |
| [0096](0096-each-line-of-the-record-carries-the-one-before-it.md) | Each line of the record carries the one before it | Proposed |
| [0097](0097-my-own-programs-can-stop-a-landing.md) | My own programs can stop a landing | Proposed |
| [0098](0098-a-loop-works-through-a-list-i-committed.md) | A loop works through a list I committed | Proposed |
| [0099](0099-a-label-makes-an-issue-work.md) | A label makes an issue work | Proposed |
| [0100](0100-the-assembly-line-is-read-from-the-records.md) | The assembly line is read from the records | Proposed |
| [0101](0101-a-share-of-the-changes-waits-for-me.md) | A share of the changes waits for me | Proposed |
| [0102](0102-an-organization-signs-the-loosest-rules.md) | An organization signs the loosest rules | Proposed |
| [0103](0103-the-record-goes-to-the-organizations-log.md) | The record goes to the organization's log | Proposed |
| [0104](0104-a-loop-starts-from-the-newest-main.md) | A loop starts from the newest main | Proposed |
| [0105](0105-hold-a-release-for-security-and-switch-off-what-is-not-ready.md) | Hold a release for security and switch off what is not ready | Accepted |
| [0106](0106-start-google-and-grok-under-rules-of-crewkite-at-night.md) | Start Google and Grok under rules of CrewKite at night | Proposed |
| [0107](0107-use-a-projects-own-settings-after-a-yes.md) | Use a project's own settings after a yes | Proposed |
| [0108](0108-a-scanner-reads-each-change-before-it-merges.md) | A scanner reads each change before it merges | Proposed |
| [0109](0109-work-on-the-same-files-waits.md) | Work on the same files waits before it is written | Proposed |

## Writing a new record

Copy this outline into the next number. Keep it under a page.

```markdown
# NNNN. Decision in plain words

- Status: Proposed | Accepted | Superseded by NNNN
- Date: YYYY-MM-DD

## Context

What forced the decision. Facts and constraints only.

## Decision

What I chose, stated so someone could check the code against it.

## Why

The reasons, in first person, including the alternatives that lost.

## Consequences

What this costs, what it rules out and what has to happen next.
```

Anyone can propose a record. Only I move one to Accepted.
