# Local context benchmark results

I ran the same existing bench CLI task on a MacBook Pro with an Apple M5 Pro, 48 GB of unified memory and macOS 27.0.1, build 26A434. The model was openai/gpt-oss-20b in MLX MXFP4, through LM Studio 0.4.26+4. The plain coding loop was OpenAI's interactive coding CLI 0.172.0 in local mode. The native chat displayed Low Reasoning and the measured runtime prompts recorded the same setting. The CrewKite trial used candidate b67b535f09b18a9383ee7e638a1cb743d1045655, version 1.0.0, with the Tandem graph and no recipe. Every CrewKite role used Local.

The pinned source is e8829aa0493411b959521527395ac00e984392ea. I froze the primary task, source manifest, method and acceptance cases in 22ad67488a5c65660175ebcb6fa4a38dddd03478 before any trial. A checkout passes when the fixture's existing tests and both acceptance cases pass. The untouched source passed its seven existing tests and failed the two acceptance cases. An independent implementation passed all nine in the same protected grader.

Each scored arm passed zero of three trials on this workload and build.

## Runs

| Trial | Context | Tests | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| A1 | 8,192 | 7/9 | ≤14.743 | unknown | unknown | unknown | unknown | Native chat refused the prompt |
| A2 | 8,192 | 7/9 | ≤1.713 | unknown | unknown | unknown | unknown | Native chat refused the prompt |
| A3 | 8,192 | 7/9 | ≤0.970 | unknown | unknown | unknown | unknown | Native chat refused the prompt |
| B.1 | 8,192 | 7/9 | 149.421 | 28 | 160,312 | 3,200 | 6,332 | Read the CLI source, then sent unrelated searches and clarification requests. Ended with raw text containing an unexecuted listing call. No edit. |
| B.2 | 8,192 | 7/9 | 19.166 | 4 | 22,644 | 206 | 6,330 | Listed repository and bench paths, then declined the task. No edit. |
| B.3 | 8,192 | 7/9 | 27.583 | 4 | 22,778 | 560 | 6,447 | Listed repository paths and replied with an outline of the changes. No edit. |
| B2.1 | 16,384 | 7/9 | 13.217 | 4 | 22,646 | 222 | 6,332 | Listed repository and bench paths, then said the task was too large for one turn. No edit. |
| B2.2 | 16,384 | 7/9 | 12.472 | 4 | 22,641 | 202 | 6,339 | Sent a malformed listing call, retried it successfully, then declined the task. No edit. |
| B2.3 | 16,384 | 7/9 | 15.988 | 4 | 22,644 | 276 | 6,329 | Listed repository and bench paths, then declined the task. No edit. |
| C.1 | 8,192 | 7/9 | 53.514 | 14 | 73,687 | 790 | 6,521 | The orchestrator finished with a raw search call and no plan. |
| C.2 | 8,192 | 7/9 | 92.680 | 10 | 51,196 | 2,026 | 6,519 | The orchestrator returned slice JSON in a Markdown fence. No plan card. |
| C.3 | 8,192 | 7/9 | 84.905 | 11 | 58,835 | 1,812 | 6,460 | The orchestrator wrote a prose plan. No plan card. |

The app displayed the same refusal in all three A runs. “The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input.” The loaded tokenizer counted 20,373 tokens in the complete frozen prompt and 20,440 with its chat template. The input already exceeded 8,192 by 12,248 tokens. The app gave no per-call usage figures. A timings are the latest observed refusal time after send.

For the coding loop, wall time runs from the first submitted task to the terminal reply. Input, output and largest input come from the Local runtime's completed call statistics, including ancillary calls during the measured turn. The largest input is the peak reported prompt count. The runtime did not report peak live context occupancy. The retained CLI message matched the frozen task digest on each run. The launcher verified successful fixture reads and writes, denied outside reads and writes, and loopback-only networking before inference. Early diagnostics with an incompatible nested sandbox are retained below and excluded from scoring.

In B.2, the first task call used 6,132 prompt tokens before any source listing. The three 16,384-token runs all declined after path listings, with peak reported inputs below 6,400 tokens.

LM Studio reported 11.27 GiB at both model loads. Its estimate was 15.78 GiB at both windows and labeled low confidence. I observed 45% system-wide free memory after the 16,384 load and 43% after restoring 8,192, with the original four predictions setting. These two point readings give no isolated context-memory cost.

The checkout-promotion calibration counted 2,582 tokens in its original prompt and 2,649 after applying the model's user-message template. The formatted fixture measured 2,609 raw and 2,676 framed tokens. Both fit in 8,192. I ran no inference with this calibration.

The exact primary prompt SHA-256 is 37ab61fb35c34b689360eac20991eaa55456bf60a78349ab94726e6bc772d217. The [input digests](primary/digests.txt) identify the exact prompt and grader bytes. The file inputs, use of the pinned source and acceptance procedure are in [the benchmark method](primary/method.md).

All three scored CrewKite trials ended at planning. The controller ran no builder, review or declared check on those runs. The first tried source reads until it reached a tool or context bound, then left a raw search call as the visible reply. The result applies to this frozen workload and pinned 1.0.0 build.

The [machine-readable receipts](primary/evidence.json) retain per-call timing and token counts, controller turn states and which runs scored.

## Protocol and source-range rerun

I repeated C on 1.0.0 candidate 461d3c98ee25ebe32270101e65898061fcb0e4aa after the Local protocol retry and measured file-range changes. The rerun used the same fixture, task, model, grader, 8,192-token window and Tandem crew. It passed zero of three.

| Trial | Tests | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| C.1 | 7/9 | 80.497 | 2 | 6,053 | 2,435 | 3,051 | The controller retried once. Both replies had an untagged JSON fence and invalid source ranges. |
| C.2 | 7/9 | 58.660 | 10 | 51,508 | 1,497 | 6,767 | One untagged JSON fence held four schema-valid slices. The controller recorded no plan. |
| C.3 | 7/9 | 61.157 | 11 | 58,465 | 1,592 | 6,468 | One untagged JSON fence held six schema-valid slices. The controller recorded no plan. |

The first run exercised the new controller retry. The model returned an untagged JSON fence again, and both drafts also exceeded the 120-line source-range rule. In C.2 and C.3 the whole response was one ordinary JSON fence. The existing plan schema accepted the body of each in a read-only diagnostic. The normal entry point created no plan card and ran no builder or check in either trial.

I also ran the existing assignment calculation against the exact proposed file scopes and original fixture bytes in memory. The four C.2 slices fit the 11,112-byte Local slice budget. Three of the six C.3 slices would remain unassigned because their unscoped files exceed it. These are assignment diagnostics. Neither experimental draft was submitted for execution.

## Explicit JSON and admission rerun

I repeated C on 1.0.0 candidate fc6e45f60c779cd7cf36e0b6d766ee667c77925c after the explicit JSON and admission feedback changes. The runner waited for the latest orchestrator and a card from its completed turn. The same fixture, model, 8,192-token window, Tandem roles and grader applied. This candidate passed zero of three.

| Trial | Tests | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| C.1 | 7/9 | 110.751 | 20 | 100,960 | 2,832 | 6,502 | The retry replaced an oversized range with two ranges on the same file. The schema refused the duplicate path. |
| C.2 | 7/9 | 76.252 | 14 | 76,297 | 1,741 | 6,706 | A raw final-channel marker preceded the JSON. No plan or retry followed. |
| C.3 | 7/9 | 137.763 | 24 | 135,519 | 3,620 | 6,786 | The retry left four ranges of 200 to 201 lines. The controller reported each range and stopped. |

All three trials stopped at planning. The first and third exercised the precise retry feedback. The first named two disjoint ranges in the same CLI file, while the third kept oversized ranges after the feedback. The second returned raw model framing before the JSON. An offline schema read of that body also found four range violations. No trial started a builder or ran the declared syntax check.

## Native structured correction rerun

I repeated C on 1.0.0 candidate ac111ab4cb647122aa95cef5a39afb152f4b5b13 with native structured correction and disjoint source ranges. The model, 8,192-token window, frozen fixture, Tandem roles and protected grader stayed fixed. This candidate passed zero of three.

| Trial | Tests | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| C.1 | 7/9 | 51.707 | 10 | 53,223 | 1,603 | 6,485 | Raw final Plan framing preceded a bare JSON object. No retry or plan followed. |
| C.2 | 7/9 | 39.224 | 14 | 64,493 | 959 | 6,204 | Raw commentary framing held a file-read request. No retry or plan followed. |
| C.3 | 7/9 | 50.556 | 10 | 53,767 | 1,452 | 6,722 | A bold Plan heading preceded a bare JSON object. No retry or plan followed. |

All three trials ended at the first orchestrator reply. No structured correction, builder or declared check ran. In a separate unscored diagnostic, the same loaded model accepted a tools-free native SDK call with a two-field JSON schema. It returned `{"startLine":7,"lineCount":4}`. That request tested the engine with one simple range. The scored trials did not exercise a full structured plan.

## Framed plan and tools-free recovery rerun

I repeated C on 1.0.0 candidate ad4d3c3659456d502170b456b0bdecc1b5e61920 with recovery for explicit bare plan framing and raw tool replies. The same task, model, 8,192-token window, Tandem roles and grader applied. This candidate passed zero of three.

| Trial | Tests | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| C.1 | 7/9 | 122.246 | 19 | 87,881 | 3,857 | 7,127 | Native correction returned JSON for one write slice with no files or check. Admission stopped the plan. |
| C.2 | 0 ran | 951.971 | 218 | 938,258 | 27,770 | 7,553 | Two slices merged files and two merged none. Slice 5 was still in review at the deadline and slice 6 had no assignment. Three test files failed on import. |
| C.3 | 7/9 | 3.601 | 1 | 3,028 | 51 | 3,028 | The first reply declined the request. No edit. |

In C.1 the controller rejected malformed JSON and asked for one correction. The native structured call returned one write slice with an empty file list and no check. Its brief was mostly punctuation. The controller reached normal plan admission and reported the missing declared check. C.3 returned a generic refusal before proposing a plan.

C.2 started from a plan with five assigned slices and one unassigned slice. The sixth slice asked for lines 200 to 310 in a 126-line file. Two slices merged files after Local build, review and repair. Two more finished with zero files merged. The runner reached its 900-second execution deadline during slice 5. The token totals cover 217 completed calls. One call had no final counts. The runner recorded nine passed syntax checks in its final thread view. The protected grader loaded three test files, and all three reported the same parse error in the changed manifest. Zero behavior cases ran. The bundled Node returned success for `--check` on that exact file. The protected import raised `ERR_INVALID_TYPESCRIPT_SYNTAX`. A repair had commented out the schema declaration and left its method chain behind.

## Assignment feedback and scoped review rerun

I repeated C on 1.0.0 candidate a4c9fe1c7010793973ab303526eb5c07398cad96 after the assignment, Local correction and review scope changes. The runner required an assignment for every slice before starting a plan. The same task, model, 8,192-token window, Tandem roles and grader applied. This candidate passed zero of three.

| Trial | Tests | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| C.1 | 7/9 | 98.522 | 15 | 67,717 | 3,233 | 6,224 | Native correction named the declared check. The correction validator rejected an absolute path. |
| C.2 | 7/9 | 114.895 | 20 | 104,763 | 3,790 | 6,807 | Native correction named the declared check. The correction validator rejected an absolute path. |
| C.3 | 7/9 | 24.182 | 11 | 59,282 | 622 | 6,512 | The Local runtime cut a file read at line 136 and denied five further tool calls. The reply asked for the rest of the function. |

C.1 and C.2 completed native structured corrections. Both prompts included earlier file observations. Each reply proposed one writing slice and named the available check. The native JSON Schema constrained the path to a nonempty string. The second validation step enforces repository-relative paths and rejected the first file in each correction as absolute. C.3 asked for the rest of a function after its read was cut mid-line. None of the trials reached a plan card, builder or check.

I made one separate unscored comparison with a synthetic path and a small native SDK schema. With no pattern, the runtime returned the requested absolute path, `/draft folder/module.ts`. With a candidate path pattern, it returned ` /draft folder/module.ts` with a leading space. The second string matched the pattern. Its first segment would name a directory consisting of a space.

## Source paging and planner recovery rerun

I repeated C on 1.0.0 candidate 05528e706475a8d4dc264ef94d1935eba7ddcf41 with paged reads and a single tools-free recovery when the context guard blocks ordinary planning. The frozen task, model, 8,192-token window, Tandem roles and grader stayed fixed. This candidate passed zero of three.

| Trial | Tests | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| C.1 | 7/9 | 6.454 | 1 | 3,029 | 68 | 3,029 | The first reply declined the task. No source read or edit. |
| C.2 | 7/9 | 99.918 | 23 | 113,481 | 3,146 | 6,541 | Native correction named a range in a file outside its own file list. Validation stopped the plan. |
| C.3 | 7/9 | 103.901 | 27 | 143,617 | 3,063 | 6,623 | The corrected plan named a file absent from the fixture. There was no eligible Local worker. |

C.2 and C.3 both completed native structured corrections and named the available check. C.2 put the manifest in its file list and named a different path in its line range. The shared schema rejected the mismatch. C.3 ran a tools-free reply with earlier observations after the read guard intervened. Its subsequent correction proposed one slice for `packages/manifest.ts`. The source is at `packages/bench/src/manifest.ts`. The assignment check found no eligible Local worker, and the runner kept the plan without starting it. No builder, reviewer or check ran on this candidate.

## Runner diagnostics

| Setup | Scored? | Wall seconds | Local calls | Tokens in | Tokens out | Largest input | Observed issue |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 8K initial 1 | No | 26.978 | 3 | 20,181 | 303 | 8,114 | Returned an unrelated question before testing a repository read |
| 8K initial 2 | No | 42.617 | 5 | 36,409 | 865 | 8,114 | One shell request hit the nested sandbox error |
| 8K initial 3 | No | 83.539 | 11 | 85,093 | 1,718 | 8,114 | Four shell requests hit the nested sandbox error |
| 16K initial 1 | No | 38.963 | 8 | 65,412 | 486 | 9,032 | Six shell reads hit the nested sandbox error |
| C harness attempt | No | 90.930 | 13 | 60,723 | 1,755 | 6,145 | The first builder requested its declared check. The harness used an earlier scratch path and stopped before the check. |

The first CLI launch combined an outer network sandbox with an inner workspace sandbox. macOS refused the nested profile. All scored coding trials used one outer profile with explicit file and network rules, with the task and grader held fixed.

The C harness attempt proposed four slices and assigned three to Local. The runner slice was unassigned. The first builder reached a committed syntax-check request. The harness stopped before the check and merge. Its attempt is retained separately, and its grade is unrecorded. The compact command reported nothing to compact because the Local thread had no saved provider session.
