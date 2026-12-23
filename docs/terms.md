# Terms

This page says how CrewKite stands with each provider: how you sign in, what CrewKite never does, what stays with you, and when I last read the provider's terms. The details and the links to each provider's own pages are in [Provider routes](providers.md). I am not a lawyer, and a provider can change its terms after the date I give. Read the terms of your own account.

## Third-party services

When you connect a provider, you agree to follow its applicable terms and policies. You are responsible for what you send, the actions you authorize and the charges you incur. Check that you have permission to share the thread history and project context a turn includes.

Each provider sets its own rules for processing, retaining and using your data. To the extent permitted by law, Roots No Limits LLC is not responsible for consequences arising from your violation of a provider's terms.

## What CrewKite never does

[ADR 0005](adr/0005-official-clients-on-user-subscriptions.md) covers subscription routes. [Proposed ADR 0080](adr/0080-google-api-session.md) covers the Google API connection.

- It never reads a provider client's credential files. Subscription sign-ins stay with the clients. The Google API connection uses a dedicated project key saved in the Mac Keychain. Local can save a token with permission.
- It runs no proxy. The Google API connection sends a model lookup and assigned text requests directly to Google. Subscription clients make their own requests.
- It modifies no client. It starts the client you installed, or a copy it fetched itself whose macOS signature names the vendor. Before each launch it checks that the file is the one whose version it read and that no other user can write to it ([ADR 0009](adr/0009-native-client-trust-profile.md)).
- It never moves work to a second account of the same provider on its own. A limit, a credit pause, a usage stop or a handoff rule never lands on the sibling of an account a thread has run on, directly or through another provider. You cannot make that move by hand either. Once a thread has used a provider, it keeps that provider's account ([ADR 0084](adr/0084-a-thread-keeps-the-account-it-has-used.md)). You can still move it by hand to a different provider in the other set, such as OpenAI in set 1 to Anthropic in set 2. A recipe you wrote can name set 2 for its runs. A plan lane runs on the thread's set unless you pick another on the plan card before Run.
- It never falls back to paid API usage. A subscription route stops before it sends when the client reports an API key. An API connection spends only where you assign it, and no automatic move reaches one. A monthly budget you set on a connection, or one cap over all of them, stops new turns before they are sent. The budget counts reported costs and estimates, including Google API prices applied to token counts. A turn already running finishes, and a turn that reports no cost adds nothing, so spend can pass the budget. CrewKite never reads or sets a budget at the provider.
- It never buys credits, tops up an account or changes a plan. Spending existing credits is a switch per account, and it is off until you turn it on.

## OpenAI

- CrewKite signs in through the OpenAI client's own flow. Connect on the OpenAI card runs the client's ChatGPT sign-in in a client home that CrewKite keeps for itself, and the client keeps and refreshes the sign-in there. Sign out sends the client's own logout.
- It never reads or copies the credential file of your own OpenAI client, ignores a client home you set for your own use, and sets no API key. A turn on a subscription route stops before it sends if the client reports an API key sign-in.
- A second OpenAI account is in Preview. It signs in the same way in a folder of its own, and a usage limit on the first account never moves a thread to it on its own.
- You are responsible for your OpenAI plan, its limits and OpenAI's terms for your account. If you hold two paid accounts, you carry the risk under OpenAI's terms, including any limit it sets on paid accounts per device.
- I read OpenAI's plan and sign-in pages on 31 October 2026 and its terms on credential sharing, rate limits and multiple accounts on 9 December 2026. None of them names CrewKite, and OpenAI has not ruled on software that moves a job between one person's two accounts. See [OpenAI and your account](providers.md#openai-and-your-account).

## Anthropic

- You sign in to Anthropic's client yourself, with your own subscription. CrewKite starts the client you installed, or its own copy fetched from Anthropic's release host, and does not run a sign-in for the first account. A second Anthropic account is in Preview. CrewKite shows one line for your terminal that signs that account in to a folder of its own, and the line carries no flag that picks a sign-in method.
- For an Anthropic API connection, CrewKite sets the Console login method in the connection's own folder before it shows the sign-in line, and reads your subscription sign-ins again after Check sign-in. If one went signed out, Check sign-in names which one to sign in to again. The guard is meant to keep a keyless Console sign-in from signing out your other logins. I have not run the live check, so I treat it as untested against the real client.
- It passes no API key to the client and keeps the controller's other variables out of its environment. A turn stops before its first request if the client reports a known API key source.
- You are responsible for your Anthropic plan, its limits and the terms that apply to your account. If you hold two paid accounts, you carry the risk under Anthropic's terms. I have not yet confirmed two open points about the second account, which [Two accounts](providers.md#two-accounts-1) lists.
- I read Anthropic's legal and plan pages on 31 October 2026 and its terms and sign-in pages on 9 December 2026. None of them names CrewKite, and Anthropic has not ruled on software that moves a job between one person's two accounts.

## Google

- I read Google's [Additional Terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/) on 12 December 2026. The permission for the unmodified agent includes “wrapping it with a third-party user interface (e.g., via agent client protocol)”. I read that as covering CrewKite's ACP connection. Google has not approved CrewKite.
- Press Connect Google to download and check the official agent. Google handles sign-in in your browser. CrewKite keeps no subscription credential.
- The [Google API connection](providers.md#google-api-connection) uses a separate project key you supply at the terminal. Read the [API terms](https://aistudio.google.com/docs/terms) before using it. Use a free or paid project where permitted. Check the project tier yourself. Google requires paid service for API clients made available to people in the EEA, Switzerland or the UK. The linked setup instructions cover eligibility and what you can send.
- Use your own account. Do not share or resell access, use the agent's credentials outside it, bypass the runtime or turn it into a model proxy. Your plan limits apply. Check the permissions you give unattended work. See [Google and your account](providers.md#google-and-your-account).

## Local

- Local has no provider account. It talks to a model server on your computer. A Local server that needs a key gets one only through LM Studio's token entry, which is macOS only. CrewKite takes the token in a native prompt and the controller keeps it in memory. It is saved only if you turn on Remember the token on this device. The token is then encrypted with a key in the macOS keychain and bound to that one endpoint, and Forget deletes it ([ADR 0043](adr/0043-remember-the-local-token-on-this-device.md)). An OpenAI-compatible endpoint is sent no key, so a server that needs one does not connect.
- The LM Studio connection is the loopback address on this computer. An OpenAI-compatible endpoint has to be on this computer or a private network address, and a name that resolves anywhere else is refused before the first request.
- You are responsible for the licenses of the models you run and for what the server does with your data.
- I read LM Studio's own post of 8 July 2025 on 31 October 2026. It says the app is free to use at home and at work. See [Provider routes](providers.md#plans-per-family).

## Grok

- Grok is an optional provider, off until you enable it in Settings. You sign in to the Grok client yourself with `grok login` in a terminal. CrewKite starts the client you installed and never runs that sign-in.
- CrewKite authenticates with a method the client lists, `grok.com` or `cached_token`, and never with an API key. It does not read `~/.grok/auth.json`, and `XAI_API_KEY` and `GROK_*` stay out of the client's environment.
- With Allow credit spending off, which is the default, a model the client does not list is refused before a prompt is sent. CrewKite cannot read a Grok credit balance.
- The weekly plan reading is part of the Grok route. CrewKite asks the grok client for it over the ACP session with the undocumented `_x.ai/billing` method. CrewKite never calls an xAI endpoint and never touches the credential. Token and dollar counts come from what the client reports on each turn and stay on this device.
- I read xAI's terms on 13 December 2026. Section 3 allows third-party software that has its own terms. The Acceptable Use Policy forbids access "through unauthorized automated or non-human means, through a bot, script, or otherwise." The client's agent mode guide names custom apps, custom tools and ACP SDKs as its clients. No clause names `_x.ai/billing`, and xAI has not named CrewKite. Nothing in the terms forbids a third-party client that drives the official grok client on your own sign-in, so CrewKite treats Grok as an ordinary provider ([ADR 0074](adr/0074-a-second-provider-in-the-g-row.md)). [ADR 0082](adr/0082-read-the-grok-plan-as-a-preview.md) records this review. Using the Grok route is your own choice and your own risk. Sign-in and model notes are in [Provider routes](providers.md#grok-build).

## Setup words

Five words name the parts of a project's setup in CrewKite: context, hooks, loops, graphs and results. This page says what each one is here and where it lives. The file on disk and the CLI use one more word. A recipe is a graph with its hooks and its loop, saved as one JSON file in the project ([Proposed ADR 0057](adr/0057-a-recipe-is-one-file-and-only-a-saved-version-runs.md)).

| Term | What it is here | Where I set it | Where it is kept |
|------|-----------------|----------------|------------------|
| Context | What a turn is given before it starts. The project notes go to every turn. The writing rules and the project's design system go to every turn that writes. | Settings > App > Rules for the writing rules. Settings > Project > Context for the project notes. The Design page in the rail for the design system. | Writing rules and notes in the controller's database. The design system as one file in the project ([Proposed ADR 0055](adr/0055-a-project-design-system-is-one-file-in-the-w3c-tokens-format.md)). |
| Hooks | Checks that run on their own: after each turn that writes and after each merge of a slice, in Balanced and Glide, and at Accept. | A thread's Crew tab. The Hooks section of a recipe. | Per thread in the database. In the recipe file, for runs of that recipe. |
| Loops | A recipe's trigger, budget and work source. A recipe that has them starts on its own, inside the budget. | The Loop section of a recipe. The Loops view lists them and pauses, resumes or restarts one. | The trigger, the budget and the work source in the recipe file. The state and the counts in the database ([Proposed ADR 0058](adr/0058-a-schedule-cannot-be-saved-without-a-budget.md)). |
| Graphs | The order a plan runs its steps in and who runs each. Six are built in, and a recipe can set its own. | The Graph section of a recipe. The plan card, before Run, for one plan. The Graphs card in Settings > Project > Harness draws the built-in graphs and each recipe's graph as a flow chart, and changes none. | The built-in graphs ship with CrewKite. A recipe's graph is in its file, and each plan's pick is in the controller's database ([Proposed ADR 0065](adr/0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md)). |
| Results | One record per step of a plan: who ran it, what the first check and the first review said, and what became of the change. | Nothing to set. The Results view shows counts, and `crewkite results` prints and exports them. | In the controller's database, on this device ([Proposed ADR 0059](adr/0059-results-stay-on-the-device.md)). |

The Recipes page gives Graph, Hooks and Loop one line each in its empty state and beside its list. Each row in the list names Hooks when the recipe has a check command and Loop when it has a trigger or an armed loop. Together the five make up a project's harness: what the project sets up around each turn. Settings > Project > Harness shows all five for one project, and a Recipes row that counts the project's recipes. Each row has one line on whether it is set up and a button. The Context, Hooks, Loops, Recipes and Results buttons open the place that changes that part. The Graphs button moves to the Graphs card under the rows, which shows each graph. A graph changes in a recipe, or on the plan card for one plan.

### Graph steps

Every graph runs its steps in one order. A run splits the request into slices, builds each slice in its own copy, runs the slice checks, reviews, fixes what a check or the review found, merges, runs the checks on the merged copy, has the challenger argue against the result, and stops at ready for Accept. A graph cannot add a step or change the order. It sets how many review rounds and fixes a slice gets, who fixes, when the challenger runs, which builder takes which slice, whether a Local build that outgrows its window is built again, and which checks run at each stage ([Proposed ADR 0062](adr/0062-a-recipe-graph-is-data-the-runner-obeys.md)). A step a graph leaves out does not run, so a crew with no reviewer has no review. The ordinary plan picker offers Solo, Tandem and Balanced. For each plan the controller picks the one of those three whose roles the crew has, and I can pick another of them on the plan card before Run. A crew none of them fits runs a step for each role it has. A recipe run follows its recipe's graph ([Proposed ADR 0065](adr/0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md)).

A report recipe keeps the split and the challenge. Its slices only read, it has no review, fix or check, it merges nothing, and it ends with one closing message from the orchestrator. Report runs are off in this release. A report recipe with no trigger saves, one with a trigger is refused at the save, and running one is refused with a sentence that says so.

Graphs I can draw myself are not in this release.

### Long run

Choose Long run as the work of a recurring Glide loop. Give each feature an ID, a request and the recipe checks that verify it. The loop starts one feature at a time from project HEAD and keeps its progress across restarts. A feature is verified when its checks pass on the exact merged copy and that copy holds a change. The run then waits for Accept. If I edit a verified candidate, I restore the verified copy before accepting it or start a new thread for the amended request. A feature that depends on the previous one waits until that candidate is accepted and its verified files are at project HEAD.

If checks fail, retry the feature in its thread or discard the failed attempt before resuming the loop. The loop uses the recipe's allowance and waiting limits. A builder that reaches a provider limit during work leaves its draft isolated and pauses the feature. Retry starts a fresh copy and keeps the earlier draft. Each candidate stays isolated until I accept it. The loop leaves branch publication to me. [Proposed ADR 0065](adr/0065-the-controller-picks-each-plans-graph-from-a-locked-catalog.md)

### What the CLI calls them

The CLI shares the word loop: `crewkite recipe list`, `crewkite loop list`, `crewkite results`. `crewkite recipe show` prints a recipe's crew and its checks under those two names. Inside the controller the stored names still say schedule, in the table `recipe_schedules` and in commands such as `ReadSchedules`. They show in `--json` output and nowhere else a person reads, so they stayed.
