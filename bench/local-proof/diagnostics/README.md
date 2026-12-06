# Local proof diagnostics

E0 replays the first multi-slice drafts in the archived CrewKite runs without inference. E1 supplies a fixed reference plan, then uses Local for the remaining Tandem roles. E2 uses Local for the whole Tandem run. The same Local model, 8,192-token context, fixture, check, graph, isolation and deadline apply to E1 and E2. Each receipt records an unscored run.

Use the bundled Node 24. The candidate must have its workspace dependencies installed and its tracked tree clean. Keep the model fixed at MXFP4 and four parallel predictions during live diagnostics and serialize runs so their log streams can be attributed to a single trial.

```sh
node bench/local-proof/diagnostics/replay-plans.mjs /path/to/candidate /path/to/archived/trials
node bench/local-proof/diagnostics/launch.mjs E1 /path/to/candidate /private/tmp/new-trial --preflight
node bench/local-proof/diagnostics/launch.mjs E1 /path/to/candidate /private/tmp/new-trial --run
node bench/local-proof/diagnostics/launch.mjs E2 /path/to/candidate /private/tmp/another-new-trial --run
```

Preflight imports the candidate inside the runner sandbox, checks access restrictions and grades the pristine fixture with network access denied. E1 also admits the reference reply through the controller with a fixture model list. The pristine fixture must grade 7 of 9 with all seven named public tests passing. Live runners can connect only to the Local loopback endpoint. The launcher stages public test dependencies after the controller exits and then invokes the frozen, network-denied grading launcher. It retains the thread, prediction log, grade log and receipt under the trial directory. A passing diagnostic requires successful execution, an uninterrupted model log, at least nine passing grade tests, and all seven original public names present as passing tests. A receipt keeps the observer's exit and any captured records when the observer ends early. Call counts are unknown in that case.
