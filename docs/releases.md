# Releases

This page keeps the ledger for each release: the checks it passed, its checksums and what it left unqualified.

`node scripts/release-evidence.mjs --out <file>` writes a JSON manifest for the checked-out build: the commit and whether its tree was clean, package versions, the Node version, the lockfile digest and the migration count. Add `--test-output <file>` with a saved `pnpm test` log and `--artifacts <dir>` to include the test counts and the checksums of the files in that directory. On a Mac, a folder with the disk image also gets a notarization line from Apple's `stapler`. I upload the manifest to the release as `release.json`, which the site reads.

## Version 1.1.5

[Version 1.1.5](https://github.com/rjk6831/crewkite/releases/tag/v1.1.5) is tagged at `8723aeaa`, the squash of [#269](https://github.com/rjk6831/crewkite/pull/269). I built the packages from `c35b3682`. Both commits have tree `f0f65f0e`. The [changelog](../CHANGELOG.md#115) covers project settings and Grok turns.

The Apple silicon app and disk image are signed with Developer ID. Apple accepted both with no warnings. I checked both stapled tickets, Gatekeeper, strict signatures and the files in the mounted image.

The x64 DEB took longer than the two minutes I allow for packing on three attempts. I kept the limit and set zstd to level 9. The x64 download grew by about 19 MB over 1.1.4. The four Linux packages are unsigned.

| Asset | Bytes | SHA-256 |
|-------|-------|---------|
| CrewKite-macOS-arm64.dmg | 228,408,863 | `5c0136dd986430fe7a0c550358eef4f55095bdd1acaa830d9253e520cffbae55` |
| crewkite.aarch64.rpm | 204,672,841 | `4a3b686988cadfb990aee70132c2216af76e95f59a5852af8f93d0ed916a8633` |
| crewkite.x86_64.rpm | 204,906,125 | `f4c4e99eb528d0906ec1a3018462378b1bd5817b6be1ce0a5e70858add6d6c98` |
| crewkite_amd64.deb | 173,844,950 | `c8b4063e102a4fc1a8d649e119b2f73a1132e67efbea8f189b649269a80d5193` |
| crewkite_arm64.deb | 174,985,954 | `89aa3a6e048f510532dc0fc94e0adbff0c5b8cfbd3f1624b2b09cb925a65d5b7` |

I downloaded all five installers, `SHA256SUMS` and `release.json` without signing in. All seven sizes and SHA-256 digests matched.

[CI](https://github.com/rjk6831/crewkite/actions/runs/52770671542) passed all 11 jobs. On Apple silicon, `pnpm verify` reported 1,675 passed and eight skipped. Both desktop tests passed. The receipt kept the counts but missed the file names in the test output. I matched the completion lines to all 317 tracked test files. Each finished once.

The native Linux package run passed all nine jobs. On each architecture 1,658 tests passed and 21 were skipped. The installed app opened twice on Ubuntu x64 and arm64 under an ordinary account. All four renderer records showed the sandbox and context isolation on and Node integration off. I checked the RPMs in Fedora containers. I have yet to run the Fedora desktop.

I opened separate 1.1.2 and 1.1.4 homes with the signed Mac app. Drafts survived both upgrades and two restarts. From 1.1.2 the database moved from schema 39 to 40. The older controller and CLI refused the upgraded home. I reopened the manual and automatic backups separately with 1.1.2. From 1.1.4 there was no migration. CLI JSON stayed at version 28. I used scripted provider replies. I have yet to run these packages overnight with live providers.

## Version 1.1.4

[Version 1.1.4](https://github.com/rjk6831/crewkite/releases/tag/v1.1.4) is tagged `v1.1.4` at `553667ef`, the squash of #266. I built the packages from `af0c99e6`. Both commits have tree `e7dbd5cf`. I included the 1.1.3 candidate from #265 in this release. There was no separate 1.1.3 download. The [changelog](../CHANGELOG.md#114) lists the changes.

The macOS arm64 app and disk image have Developer ID signatures. Apple accepted both with no warnings. I checked both stapled tickets, Gatekeeper assessments and the contents of the mounted image.

The unsigned DEB and RPM packages came from [Linux run 52176167908](https://github.com/rjk6831/crewkite/actions/runs/52176167908). I checked the package headers and digests for both architectures. On Ubuntu x64 and arm64, the installed app opened twice as a regular account. All four renderer records show the sandbox and context isolation on and Node integration off. The RPM checks covered installation in Fedora containers. Native Fedora desktop launch remains open.

| Asset | Bytes | SHA-256 |
|-------|-------|---------|
| CrewKite-macOS-arm64.dmg | 227,413,182 | `13adf41863145e4de69f43c1fef07b187c7213f6c475967694450bc96fc214cf` |
| crewkite_amd64.deb | 155,145,116 | `d0c052ca9be482b6728da866701c5a11ade3406508e6f0098fb536d42996329b` |
| crewkite_arm64.deb | 154,069,974 | `bcf5bd8b2d75178df462f6139e490a304fad53ed5a0ea880cf0241f63ae9be1d` |
| crewkite.x86_64.rpm | 204,906,746 | `e58d735c57d6939705a8cdf677a7b5a7e49f73fca1ad66b9b2d7c912eccdf007` |
| crewkite.aarch64.rpm | 204,672,291 | `029c7ff2e58f7e9837ec4b3106d4c4ce9b5d83f7f9ec28330cf753ae66e140af` |

I downloaded the five packages, `SHA256SUMS` and `release.json` without signing in. The sizes and SHA-256 digests of all seven matched the files I uploaded.

On Apple silicon, `pnpm verify` ran 1,678 tests on `af0c99e6`. Of those, 1,670 passed and eight were skipped. Both desktop tests passed. The manifest records the totals. Its file list is empty because the reader missed the completion lines in this log format. I compared those lines with the tracked test paths. All 317 files completed once.

[CI run 52172976579](https://github.com/rjk6831/crewkite/actions/runs/52172976579) passed all 11 jobs on attempt 4. The Linux package run passed all nine jobs on attempt 2. The earlier attempts stopped before the test steps started. The commit stayed the same.

I opened a 1.1.2 home with the signed 1.1.4 bundle. A draft survived the move from schema 39 to 40. I saved a second one and reopened both. The 1.1.2 controller and CLI refused the newer home without changing the database. I opened the manual and automatic backups separately with 1.1.2. Each had the original draft. See [Upgrade from 1.1.2](preview.md#upgrade-from-112) before installing.

I opened the signed window twice with its bundled controller running separately. I entered Away and came back with no threads running. I have yet to check first open after a browser download or a live overnight run on these packages.

## Version 1.1.2

[Version 1.1.2](https://github.com/rjk6831/crewkite/releases/tag/v1.1.2) is tagged `v1.1.2` at `11b1e62b`, the squash of #263, tree `41e3c11d`. I built the packages from `3058322c`, which has the same tree. The [changelog](../CHANGELOG.md#112) lists the changes. The [security advisory](https://github.com/rjk6831/crewkite/security/advisories/GHSA-8qmf-qx8h-3qff) covers the gaps this version closes, and [ADR 0105](adr/0105-hold-a-release-for-security-and-switch-off-what-is-not-ready.md) says what is off for now. The database stays at schema 39 and the CLI's JSON lines move to version 27. [Upgrade from 1.1.1](preview.md#upgrade-from-111) has the steps.

The macOS arm64 app and DMG are signed with Developer ID and carry stapled notarization tickets. The DEB and RPM packages come from [Linux run 51962897079](https://github.com/rjk6831/crewkite/actions/runs/51962897079), which passed on attempt 1. They are unsigned. The package headers identify CrewKite 1.1.2 and each architecture, and the digests match the run's receipts.

| Asset | Bytes | SHA-256 |
|-------|-------|---------|
| CrewKite-macOS-arm64.dmg | 228,380,050 | `acfb9c7e470c30326e874562d68f199164877a9eac667e8fa118f6a3293ade9f` |
| crewkite_amd64.deb | 155,115,644 | `c80feb90416c3a3f9f5a3000ac9fcc874c7e3c7979ae4f2c9b50106eda6f12c2` |
| crewkite_arm64.deb | 154,059,850 | `0cf8b46a69008d5891891cfe429e148218f7aec117ddd29f6e0f06a2958d3113` |
| crewkite.x86_64.rpm | 204,865,647 | `265656b4355fd5c6c13bd0401577b3e34761b6e244d47a7fb0b7b4678ca0bbc5` |
| crewkite.aarch64.rpm | 204,628,566 | `bc4f2033038fb7e3a12bf1d578387fd58c4265051b2eeef783cb0d28b5a21d19` |

`SHA256SUMS` on the release page lists the same five digests. Anonymous downloads of the five packages matched it.

`pnpm verify` ran 1,602 tests on `3058322c`: 1,594 passed, none failed and eight that need Windows were skipped. Both desktop tests passed. [CI run 51962959506](https://github.com/rjk6831/crewkite/actions/runs/51962959506) passed on attempt 1.

Before signing I opened the packaged Mac app on a home that 1.1.1 had opened. I left on the Away page with nothing running, ended the controller, came back and quit. 1.1.1 then opened the same home again. No question was refused while away in that check, and 1.1.1 cannot read such an event.

I ran an earlier build, `70db55bb`, for three hours with OpenAI and Anthropic. The window stayed open, and about 18 minutes had active turns. I ended the controller once with two reviews open. The first and third threads finished after that, and a loop made its three runs. The plan in the second thread stopped in review, because CrewKite read a search pattern that leaves `.git` out as a path outside the copy. It stayed stopped. `3058322c` has the fix, and an offline test accepts the same pattern. That plan has not run again.

I have not run a whole night, and I sent no live prompt from these packages. No turn was held at a usage stop in the three hours. Google's client 1.6 has not run in CrewKite on a Mac. The live checks that were open for 1.1.1 are still open, and [Live acceptance](live-acceptance.md) describes them.

## Version 1.1.1

[Version 1.1.1](https://github.com/rjk6831/crewkite/releases/tag/v1.1.1) is tagged `v1.1.1` at `380b369c`, the squash of #260, tree `bda2c2d9`. I built the packages from `25b00699`, which has the same tree. The [changelog](../CHANGELOG.md#111) lists the changes, the security fixes among them. The database stays at schema 39 and the CLI's JSON lines at version 26. [Upgrade from 1.1.0](preview.md#upgrade-from-110) has the steps.

The macOS arm64 app and DMG are signed with Developer ID and carry stapled notarization tickets. The app from the published DMG opened a home made by 1.1.0, its controller reported ready and both threads were there. The DEB and RPM packages come from [Linux run 51835932244](https://github.com/rjk6831/crewkite/actions/runs/51835932244), which passed on attempt 1. They are unsigned. The package headers identify CrewKite 1.1.1 and each architecture, and the digests match the run's receipts.

| Asset | Bytes | SHA-256 |
|-------|-------|---------|
| CrewKite-macOS-arm64.dmg | 228,198,814 | `2d76ac404cc738415f4282dd69a97721dbbf5cca2a0c96fb35b0761905d7dd00` |
| crewkite_amd64.deb | 155,118,982 | `ccebc75b35936e79ec7553c527e903a902ce3a4a508fb97d65fbe627ecb52641` |
| crewkite_arm64.deb | 154,019,834 | `99eaec3a8b4056d8ffd88a0fe3ab21d7cf460727dc7a65fb0d0714ba631e2179` |
| crewkite.x86_64.rpm | 204,821,425 | `5bdde18c60f87b4a0f706e76618424a6000fef4767925e47cdb73aba2e5b5157` |
| crewkite.aarch64.rpm | 204,581,774 | `3646a28dfd3c956d7d0e5297a491b28413dcb22df1ece8b9e864af9fdd5d38a8` |

`SHA256SUMS` on the release page lists the same five digests. Anonymous downloads of the five packages from the latest download links matched it.

`pnpm verify` ran 1,554 tests on `25b00699`: 1,546 passed, none failed and eight that need Windows were skipped. The desktop journey passed. [CI run 51835989543](https://github.com/rjk6831/crewkite/actions/runs/51835989543) passed on attempt 1.

For the stricter command check I also ran about 196,000 random commands the rule allows, in copies full of links on my Mac, and watched the files outside. None was opened. That check is not part of the test suite.

I sent no live prompt from these packages. The move to another provider in the middle of a step has run only against scripted limits. The `node_modules` reads and the check on a Grok edit through a link have run only against scripted clients. The live checks that were open for 1.1.0 are still open, and [Live acceptance](live-acceptance.md) describes them.

## Version 1.1.0

[Version 1.1.0](https://github.com/rjk6831/crewkite/releases/tag/v1.1.0) is tagged `v1.1.0` at `82f074c5`, the squash of #246, tree `34374c67`. I built the packages from `ab60000c`, which has the same tree. The [changelog](../CHANGELOG.md#110) lists the changes. [Upgrade from 1.0.0](preview.md#upgrade-from-100) covers schema 39 and CLI JSON version 26.

The macOS arm64 app and DMG are signed with Developer ID and carry stapled notarization tickets. The app from the final DMG opened in a new workspace and its controller reported ready. The DEB and RPM packages come from [Linux run 51298088790](https://github.com/rjk6831/crewkite/actions/runs/51298088790), which passed on attempt 1. They are unsigned. The package headers identify CrewKite 1.1.0 and each architecture, and the digests match the run's receipts.

| Asset | Bytes | SHA-256 |
|-------|-------|---------|
| CrewKite-macOS-arm64.dmg | 226,813,830 | `0dc7295d66bac80085364eb31a8e37955f66e31007c9aac50bcaa18977e8fefc` |
| crewkite_amd64.deb | 153,845,642 | `167b043f52f9b52f53548b4ac7051cd0767ead3aa69c25f4fc1c9746e2f2f800` |
| crewkite_arm64.deb | 152,835,656 | `d51c56d3d60f1a05089c512dbef4309fa401802380992a55e55fefa9f6189ce8` |
| crewkite.x86_64.rpm | 203,546,905 | `68eb6988776832c5551087c51fd41bb06008c03b354a32565cf677c02b206f10` |
| crewkite.aarch64.rpm | 203,310,723 | `b996a1958c4398b57d3c0fcdfd2b4331d6d6b385ef4de8205954911e2e9ae75e` |

`SHA256SUMS` on the release page lists the same five digests. Anonymous downloads of all six files from the latest download links matched it.

`pnpm verify` passed 1,453 tests and the desktop journey on `ab60000c`. [CI run 51298090718](https://github.com/rjk6831/crewkite/actions/runs/51298090718) passed on attempt 2, after a native client timing test stopped early on one arm64 shard. I reran that job with nothing changed.

Second accounts remain in Preview. Grok is an ordinary optional provider. I sent no live prompt from these packages. The live second-account sign-out checks on Linux and the live check that an Anthropic API sign-in leaves subscription sign-ins alone are still open. [Live acceptance](live-acceptance.md) describes them. I have no live [benchmark comparison](bench.md) to report for this build.

On 22 December 2026 I checked the [Google project route](providers.md#google-api-connection) in a signed and notarized Apple Silicon test build at `8f595744`. I confirmed the project was on the Free Tier with billing off. The model lookup only checks access. One text turn on `gemini-3.5-flash-lite` returned the requested sum. CrewKite recorded 749 input and two output tokens. The local budget counted a $0.000230 estimate. The reported charge field stayed empty.

Restart recovered the assignment and reply without another key entry. Disconnect kept the assignment and Check restored access. After Forget and a second restart the connection and assignment were gone. The reply and monthly total stayed. I did not test a paid project.

## Version 0.4.0

[Version 0.4.0](https://github.com/rjk6831/crewkite/releases/tag/v0.4.0) is tagged `v0.4.0` at `e8829aa0`, tree `5ebe985b`. Recipes can set their own graph, with named builders, assignment rules and checks at each stage. The plan card draws each step and its state. The Design page supports token references and modes, and imports and exports token files. This release also adds usage stops per provider and keeps permission grants with the provider and sign-in that received them. The [changelog](../CHANGELOG.md#040) lists the changes.

The macOS arm64 app and DMG are signed with Developer ID and carry stapled notarization tickets. The DEB and RPM packages come from [Linux run 47561955511](https://github.com/rjk6831/crewkite/actions/runs/47561955511) on the same commit. Arm64 passed on attempt 1 and x64 passed on attempt 2. The package headers identify CrewKite 0.4.0 and each architecture. All four digests match the run's receipts.

| Asset | Bytes | SHA-256 |
|-------|-------|---------|
| CrewKite-macOS-arm64.dmg | 225,335,796 | `124bb9c66f65da18b3e224ca326b1031a7070a06ff4203abc222f3b7b9515190` |
| crewkite_amd64.deb | 153,783,368 | `f3d1d28a203a085915c271071356b9a37ea88917e213c0fa7bbc43042f68618c` |
| crewkite_arm64.deb | 152,685,842 | `a72a53044985702bab1838397537f1cd7a68f7bbc9d2d6aba666bc6a645cf31b` |
| crewkite.x86_64.rpm | 203,366,521 | `361ae03d9f8ccaa8782b173147a363b37e35096e8764a7f5abf1ed1de035e9f0` |
| crewkite.aarch64.rpm | 203,139,022 | `ec278f04e05b54a02d24b1df7efbfffb2b4a04cd38cb1da5e16ea8e611fcc849` |

I downloaded all six files through the public latest links. The downloaded `SHA256SUMS` matched the staged manifest, and all five binaries matched their digests. Gatekeeper accepted the downloaded DMG as Notarized Developer ID. Check for Updates in the signed macOS 0.3.0 app offered 0.4.0.

I upgraded a copy of a 0.3.0 home with the signed macOS arm64 app. The database moved from schema 27 to 32 and wrote `state.sqlite.before-v27.sqlite` beside `state.sqlite`. All 183 recorded IDs survived, including 11 threads, 39 turns, 124 entries and the saved recipe. Both projects and the threads I checked were visible, and the recipe opened. The signed 0.3.0 app refused the upgraded home with "The database needs a newer controller." The upgraded database and its schema 27 backup kept their SHA-256 digests. Quit 0.3.0 before opening 0.4.0 on the same home. Scripts that read the CLI's `--json` lines need to accept `v` 19.

On the upgraded copy I ran a Glide plan through Accept and checked the graph's live step states, the queued reply explanation, a Balanced Google edit, a Local side question and a refused push through the CLI. The Design page opened to its setup screen because the project had no design system. I canceled the OpenAI API key prompt after checking that its input stayed hidden.

## Version 0.3.0

[Version 0.3.0](https://github.com/rjk6831/crewkite/releases/tag/v0.3.0) is tagged `v0.3.0` at `1f0bf5b0`, the squash of #163, tree `69ddef75`. It adds five parts of a project's setup: context, hooks, loops, graphs and results. Context is what every turn is given, which is the project notes, the writing rules you turn on and the project's design system. Hooks are the project's checks, which run after each writing turn and again at Accept. Loops are runs that start on their own inside the limits you set. A graph is a crew and the order its steps run in, and 0.3.0 runs one fixed graph shape: plan, build, review, fix, merge. Drawing your own graph comes next. Results keep one record per plan step on this device. A recipe is the file in the project that saves a graph with its hooks and its loop. The release also adds GitHub writes from the thread and API connections. It also fixes the Google hold that the [Google metadata hold](google-metadata-hold.md) page describes. The [changelog](../CHANGELOG.md) lists every change.

The macOS arm64 DMG is signed with Developer ID and notarized, with the ticket stapled to both the app and the DMG. Linux packages come from [run 47315202206](https://github.com/rjk6831/crewkite/actions/runs/47315202206) on the same commit: a DEB and an RPM for x64 and for arm64. Each package header says crewkite 0.3.0 with its architecture, and each digest matches the run's receipt.

| Asset | Bytes | SHA-256 |
|-------|-------|---------|
| CrewKite-macOS-arm64.dmg | 225,259,105 | `28bafe45791cd98d8a53c58ce97012a92aabaab7c9ad723319d049d714056456` |
| crewkite_amd64.deb | 153,067,082 | `db5f18b53e6753fb1f3e8518a3e30a2c256c04866d94f11f97a489fcd198c0b6` |
| crewkite_arm64.deb | 152,006,982 | `387942ef4293b232cd4a40520e0888ef4339c683d153dec2b240db5c691db44f` |
| crewkite.x86_64.rpm | 202,583,297 | `1e206498e4e6b22cff6d9d560524d91b23feeb59ab83fe89aa2d51bbdae08377` |
| crewkite.aarch64.rpm | 202,352,672 | `51514430d3cb51e62934c156c39673259da3adaca33db56ecb9bb6e5184e2f50` |

`SHA256SUMS` on the release page lists the same five digests. Anonymous downloads of all six files from the latest download links matched it. The downloaded DMG passes Gatekeeper as Notarized Developer ID, and Check for Updates in 0.1.0 offers 0.3.0.

Two parts are in this build and switched off, each behind one controller option that is off in the app. Checklist work for loops is refused at the save and at the run, because its reader goes line by line and does not follow every rule of the markup. Report runs are refused when they run, and a report recipe with a trigger is refused at the save, because Accept is not yet refused on a report thread. The editor shows both choices as not available.

This version moves the database from schema 21 to 27. Before the migration runs, the controller writes a copy of the database at its old version beside it. For a home that 0.1.0 used, that copy is `state.sqlite.before-v21.sqlite` next to `state.sqlite` in the controller's `home` folder. Once 0.3.0 has opened a home, 0.1.0 refuses it and changes nothing. It opens no window and writes "The database needs a newer controller." to stderr. Opening 0.3.0 again is the way forward.

Going back to 0.1.0 means that copy. It holds nothing done under 0.3.0, and I have not qualified that rollback. If you take it, quit CrewKite first. Move `state.sqlite` and any `state.sqlite-wal` and `state.sqlite-shm` beside it out of the folder, then copy the backup in as `state.sqlite`. SQLite can apply a leftover `-wal` file to the old copy.

If 0.1.0 is still running when 0.3.0 opens on the same home, the desktop refuses to attach and says "An older CrewKite is still running with this home. Quit it from its menu, then open CrewKite again." A launch on the same profile finds the running app holding the profile's single-instance lock. It reads the controller record in the home and says the same sentence in a dialog before it quits. When the record names no older controller, the dialog says "CrewKite is already open with this profile. Use the window that is open." A home that a newer CrewKite already moved to its schema stops the launch earlier, with "CrewKite could not start. The database needs a newer controller." These refusals leave the existing controller and database alone. A running 0.1.0 controller keeps its home at schema 21 until it quits. If 0.1.0 crashed and no CrewKite window is open, its controller can still run with no menu to quit from. Logging out or restarting the computer ends it.

Quit CrewKite 0.1.0 before you open 0.3.0. If 0.1.0 is still open, 0.3.0 refuses to share its home but may not show the dialog; quit it from Activity Monitor.

CrewKite runs the newest trusted copy of each provider's client: the search path, the provider's desktop app and CrewKite's own folder are all searched. The fetch of a newer OpenAI or Anthropic client into CrewKite's folder has run only against a fake fetcher. It has never run against the real hosts, and its first live check is open. The Google chat route runs the newest Google agent that carries Google's signature and keeps the 1.4.0 agent as the fallback. The Google fetch and the newer agent have run only against scripted replies until the live check. Each fetch writes one `fetch` line to the controller log, so the live check can show which hosts it asked and why a fetch got nothing.

A thread can stay held when CrewKite cannot confirm that a process it started has ended, because its number is now in use or it never recorded one. Accept, Discard and Delete stay refused on that thread. Its unaccepted work stays on disk in the thread's scratch copy under the controller's `home` folder, and other threads keep working.

I upgraded a copy of a real 0.1.0 home with the installed, signed app on macOS arm64. The home moved from schema 21 to 27 and left `state.sqlite.before-v21.sqlite` at schema 21 beside it. Its 9 threads, 33 turns, 105 entries and saved crew came through unchanged, and the old thread opened in the window. The installed 0.1.0 then refused the upgraded home with "The database needs a newer controller.", opened no window and left the database byte for byte the same. Offline, a test fills a schema 21 home with the state 0.1.0 writes, upgrades it to schema 27 and checks every unchanged table byte for byte, the settlement each old Google metadata row receives, every new table empty and the copy left at version 21. Another runs the schema check 0.1.0 ships against that upgraded home: it refuses, and no byte, mode or file in the home changes. The installed upgrade on Ubuntu 24.04 x64 and arm64 and the Fedora RPM install with its headless runtime and CLI checks are not done.

Recovery on the home where the Google hold happened, a live quota read and model refresh there, and the three Anthropic sign-in captures (healthy, expired, and just past the reported expiry) are still open. Until those captures exist, CrewKite does not compare the Anthropic expiry time with the clock. One ordinary reopen with the Local timing lines, a networked `pnpm protocol:check` against the current client builds and the missing-interpreter worker row on Linux CI are also open.

One live run covered a brand-new thread with a Tandem crew whose builder billed an Anthropic API connection: two turns sent, the rail reported $0.10 and then $0.33, the review found nothing, and Accept committed the change to a fresh branch. A recipe saved from the New recipe editor ran once with one slice, merged one file and showed in Results. An OpenAI API turn has not run, because an OpenAI API connection offers no model when the OpenAI subscription sign-in is gone. No live run has exercised a recipe saved from a real plan thread, a loop on a real allowance, a loop across an app restart, or a design system with its check on a real project. The GitHub writes, the OpenAI-compatible Local servers and the feedback issue link have no live check either. Directory-preview import is not part of this release.

## Version 0.1.0

[Version 0.1.0](https://github.com/rjk6831/crewkite/releases/tag/v0.1.0) is tagged `v0.1.0` at `a89cf34b`. It was the first installed release, and 0.3.0 replaces it. Its fixed state layout follows [Proposed ADR 0041](adr/0041-installed-distribution.md).

Version 0.1.0 started fresh installed state. Directory-preview import and installed rollback qualification wait for a later release. AppImages ship only if both architectures pass normal sandboxed launch on Ubuntu 24.04. RPM qualification requires build inspection and Fedora container installation; native Fedora desktop launch remains pending. [Distribution](distribution.md#installed-distribution-in-progress) records the required evidence.

## Earlier prereleases

[D2b UAT 05](https://github.com/rjk6831/crewkite/releases/tag/d2b-uat-05) is the current prerelease. It adds OpenAI Project model and effort selection before planning. Its [required CI](https://github.com/rjk6831/crewkite/actions/runs/39617852147) passed 146 Node claims and one desktop journey.

The 196,439,723-byte ZIP passed cold launch, restart and a UAT 04 upgrade with exact state preservation, backup and reopen. Public anonymous downloads matched all three assets. Human UAT, live account catalog discovery and alternate-model execution remain unqualified for this release. The [release receipt](https://github.com/rjk6831/crewkite/releases/download/d2b-uat-05/release.json) records source `fb735357`, tree `96cd6262`, the archive checksum and qualification limits. The package remains ad-hoc signed and unnotarized.

[D2b UAT 04](https://github.com/rjk6831/crewkite/releases/tag/d2b-uat-04) introduced a manual, trusted native Anthropic `/usage` report to the shared remaining-allowance gauges. Its [required CI](https://github.com/rjk6831/crewkite/actions/runs/39610727447) passed 144 Node claims and one desktop journey.

The 196,430,760-byte ZIP passed cold launch and restart checks. An upgrade from UAT 03 preserved the exact retained state, wrote its backup and reopened successfully. A separate-gauge fixture also passed. Public anonymous downloads matched all three release assets. Human UAT and a live Anthropic usage read remain pending. This exact candidate has an ad-hoc integrity seal and no notarization. The public [release receipt](https://github.com/rjk6831/crewkite/releases/download/d2b-uat-04/release.json) records source `25ccd74`, tree `3ef524c3`, the archive checksum and qualification limits.

[D2b UAT 03](https://github.com/rjk6831/crewkite/releases/tag/d2b-uat-03) introduced direct project task definition, the normal OpenAI Project execution path, simpler provider connection, local hardware facts, provider activity and credit status, project Python checks, and byte-exact GitHub job logs. Its [required CI](https://github.com/rjk6831/crewkite/actions/runs/39600267680) passed 139 Node claims and one desktop journey. The matching package passed its recorded static inventory, GUI, upgrade and retained-log checks. Its public [release receipt](https://github.com/rjk6831/crewkite/releases/download/d2b-uat-03/release.json) preserves the exact evidence and limits.

I completed ten real D2 backlog outcomes through the checked workflow. [D2 UAT 02](https://github.com/rjk6831/crewkite/releases/tag/d2-uat-02) then failed installed user acceptance. Downloaded launch, provider setup and persistent project-selection errors blocked ordinary use. That candidate remains available for issue reproduction.

[D2b UAT 02](https://github.com/rjk6831/crewkite/releases/tag/d2b-uat-02) adds bounded artifact reads and retained activity output to the workspace paging, provider setup and project-selection recovery released in [D2b UAT 01](https://github.com/rjk6831/crewkite/releases/tag/d2b-uat-01). Its [required CI](https://github.com/rjk6831/crewkite/actions/runs/39567783678) passed 111 Node claims and one desktop journey. The matching package passed static inventory, disposable upgrade, cold launch and same-home reopen checks. Public anonymous downloads matched all three release assets. The GitHub CLI download matched the archive; Chrome blocked this candidate before creating a file. Human UAT remains pending. Its public [release receipt](https://github.com/rjk6831/crewkite/releases/download/d2b-uat-02/release.json) records the source, archive checksum and qualification limits.

OpenAI Project is the only Project execution engine in this prerelease. Local, Google and Anthropic Project engines remain in progress. Existing saved file runs and CLI single-file support remain available. The new manual Anthropic reader has no live qualification yet. Its receipt time is local, while the report's observation age and account scope remain unknown. The reader sends no model prompt, enables no paid fallback and does not establish current task admission or exhaustion. The [daily-work plan](daily-work-slices.md) tracks the remaining slices; [D3](roadmap.md) keeps its separate approval gate.

From version 0.1.0 a release tag is the version with a leading v, for example `v0.1.0`. The tag points at the commit whose package.json files carry that version, and the earlier `d2b-uat-NN` tags keep their names.
