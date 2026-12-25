# 0073. Check slice syntax before replay

- Status: Proposed
- Date: 2026-12-06

## Context

A builder can report that it made an edit after its tool calls failed. The plan marked two slices done with zero files changed, and dependent slices ran on the old files. In the same run, a repair removed a TypeScript declaration and left its method chain behind. The project's `node --check` passed. Node 24.22.0 can report success on a TypeScript file with an import or export before parsing it as a module.

## Decision

- A writing slice needs a file delta. An empty build gets one more turn, with a fresh copy and no history from its first attempt. A second empty build stops the plan. A Long run retry can recheck its own earlier merge when its recorded files still differ from the base.
- The controller reads the changed files when a builder or fixer ends. It checks JSON with `JSON.parse` and parses TS, MTS, JS and MJS as modules. Node 24.22.0 supplies `stripTypeScriptTypes`. The controller uses transform mode when TypeScript needs it for a construct such as an enum, then passes the resulting JavaScript on stdin to `node --check --input-type=module`. If the bundled parser is unavailable, the slice stops at the gate.
- The gate reads what projects build. A JS file passes as a module or as CommonJS. A JSON file with a comment in it is read as JSON with comments. JSX and decorators stop Node's parser at their first character, so a JS file that holds them is left to the project checks. TypeScript with decorators is still parsed when its types are stripped. A file the gate could not read on the base either, such as one with Flow types, is left to the project checks too.
- Before replay writes to the thread copy, the controller checks the resulting files that differ from the base. A resolve turn already writes into the thread copy. If its syntax fails, the replay stops before adding the lane's other changes, and the existing resolve record keeps what the turn left.
- The runner saves the last version that passed the slice's gates when the graph allows a fix. If a repair breaks syntax or a declared check exits nonzero on the repair, the previous version can merge and the card keeps the finding open. The previous version must hold a pass for each enabled declared check. A missing check, a refused approval or an uncertain result does not restore a version. The controller keeps the declared check verdicts only for the exact saved version those checks read. Replay refuses if it would drop changes outside the slice that a declared check read. A slice with no earlier passing version stops.
- This is a read of the controller's copies. It loads no project code and asks no permission. The project checks and their permissions in [ADR 0066](0066-a-slice-merges-only-on-its-declared-checks-and-its-recorded-base.md) still apply.

## Why

I want a broken module caught before the next slice reads it. The compiler front end and runtime parser can find that without imports, dependency installation or a command from the project. A syntax pass says nothing about types, missing exports or behavior. Those still need project checks.

I keep the last checked bytes because a failed repair is evidence about the repair. It cannot verify a new tree or erase a finding.

## Consequences

- The syntax gate covers the listed extensions and source files up to 8 MiB each. Larger files with those extensions stop at the gate. Other file types keep their project checks.
- A restart can lose the in-memory link to a previously checked slice still waiting to merge. When that link is needed, the controller asks for another Run from the plan card.
