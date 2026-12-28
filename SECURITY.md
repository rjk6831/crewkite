# Security

## Reporting a vulnerability

Report vulnerabilities privately through GitHub's "Report a vulnerability" button on this repository's Security tab. I aim to acknowledge reports within a week.

## What CrewKite protects

- Subscription credentials stay with the official clients. CrewKite does not read those stores.
- For the [Google API connection](docs/providers.md#google-api-connection), the terminal sends a dedicated project key over the private socket. The packaged Mac helper stores it in Keychain. The renderer has no key command. Kept connections check model access on restart. Forget removes the saved key. Use a private terminal with tracing off. [Proposed ADR 0080](docs/adr/0080-google-api-session.md) covers this exception.
- Local server credentials use a separate, explicit path. In authenticated Local mode, a fixed packaged native prompt sends a dedicated Local credential into private controller memory for the authenticated loopback connection. The value is excluded from durable state, logs, saved setup, snapshots and model observations, and restarting CrewKite requires input again. A source-only launch without the fixed packaged helper has no credential-input capability. The decision for this path is Proposed in [ADR 0025](docs/adr/0025-use-an-explicit-memory-only-local-credential.md).
- Explicit no-authentication mode connects to literal loopback on this device and sends no credential. CrewKite may retain a nonsecret confirmation for the same saved configuration. It does not change the server's authentication setting or switch modes after an authentication failure.
- Writers work in scratch copies. The user's checkout, Git metadata and remotes stay untouched.
- While I am [away](docs/away.md), nobody can stop a bad command, so commands and the project's checks run in an operating system sandbox. It hides the home folder and reaches only the sites I list. I can leave without it, and then the checks run outside. Where [Landing](docs/landing.md) is on, the project's checks run in the sandbox by day too, and Landing stays off where none holds. Windows has none yet.
- The control socket accepts only authenticated clients of the same version. Workers never receive its address or token.
- Provider output renders as inert text in a sandboxed, context-isolated renderer.
- Evidence binds to exact content hashes, so changed content cannot inherit an earlier pass.
- [Landing](docs/landing.md), which can merge a change nobody read, starts off in every project. No file in a project can set its rules. Rules that let changes merge count only after the person confirms them in the CrewKite window, once for each start of the app. That yes is in the memory of the controller the app started and in no file, so a script cannot give it through the command line, the database, a request left for a retry or a controller of its own. Changes to workflows and the scripts they run, hooks, check settings, package names and programs, deploy settings and agent instructions always wait for a person, and a merge needs a check that GitHub itself requires.

## What it does not claim

- Containment of a compromised official client. The first release trusts each client's own permission system, as described in [ADR 0009](docs/adr/0009-native-client-trust-profile.md).
- Protection against malware running as the same user.
- Control over what a model does with your sign-ins inside a client that has a shell and no sandbox. Such a client can reach `git` and `gh` as you can. Branch protection on GitHub is the boundary for the base branch, with or without Landing.
- A sandbox for a project's checks by day where Landing is off. They run as you, with your files and sign-ins in reach.
- Landing's gates against a program that runs as the same user. It can merge with `gh`, send CrewKite the ordinary merge that a click sends, read the app's memory, drive its window, change CrewKite's files, or run a controller of its own. While merging is on, it can also forge the records a landing works from, such as a passed check or a clean review, in CrewKite's database. The check that GitHub requires on the base still has to pass.
- That a change which passed every landing rule is correct. The rules catch known shapes, and the project's own checks and the review do the rest. A check on GitHub also runs the change's own code, which can try to end it early.
- Safety guarantees for routes that have not passed qualification. An available client, configured connection, loaded model or selected route does not establish qualification. Available Local or other supervised native profiles can remain qualification-pending under explicit consent and bounded authority. Unsupported or unsafe routes fail closed, but not every unqualified route is disabled.
