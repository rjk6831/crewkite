# 0106. Start Google and Grok under rules of CrewKite at night

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0090](0090-refuse-at-once-while-nobody-is-here.md) for Google and Grok, and [ADR 0074](0074-a-second-provider-in-the-g-row.md) for the settings a Grok turn follows at night

## Context

ADR 0090 rests on one thing: a client asks before it acts, and CrewKite answers. Google's and Grok's clients ask about nothing that their own settings allow. Those settings are the person's, and they were written for a day with the person at the desk.

So the two sat out the night. A person whose plan is with Google or xAI had no night at all, and a crew lost a reviewer.

## Decision

While the person is away, CrewKite starts both clients under rules of its own. The person's files stay as they are.

- Google's client reads its settings from a folder of the turn, through `--cli_dir_name`. Grok's client gets a home of CrewKite's, through `GROK_HOME`. The sign-in stays where it is, and CrewKite does not open it.
- The rules refuse the client's own shell, downloads and web pages. Every read, edit and tool call asks. Both clients put a refusal before a question, and a question before a yes.
- CrewKite says yes to a read in the copy, to an edit the thread allows, and to its own thread tools. It knows its own tools on Google by a server name made up for that turn. Every yes is for one step.
- An edit of a file that a coding client takes its settings from is refused, on both.
- What the person refuses still counts. Google's refusals are carried over. Grok's cannot be yet, so a person who has some gets no Grok at night.
- Nothing is sent before the client has left a file of its own beside the rules, which shows that it took them.
- A step that ends without a question and a yes before it stops the turn. The provider then sits out that night.
- A client that cannot be held takes no turns. The Away page says why before the person leaves, and the next provider takes the work where the thread allows it. Such a turn ends as held, with its own reason. It is no usage limit, because no allowance ran out.
- Both clients end a reply at a refused question. CrewKite asks them to go on without the step, five times in a turn at most. It does the same by day on a turn that only reads, because there CrewKite does the refusing.

## Why

I could have left out only the allow rules in the person's files. Then each new setting of a client would be a way around CrewKite until I noticed it. A short file with rules I know is easier to stand behind.

A sandbox around the client would hold more, and it is separate work. The client needs its sign-in and the network, so a sandbox around it still has to let both in. The rules and the sandbox add to each other.

The programs that Google's client starts from its hook files stand in no rule. I could not switch them off, so a setup that has some is held. Grok's client reads its hooks from its home, and the home is CrewKite's.

## Consequences

- At night a model on either provider can use none of the person's own servers. On Grok the person's skills and hooks are left out as well.
- Neither runs a command, a build or a test at night. The project's checks do that.
- Google's client searches the web without a question, and no rule covers it. The search goes to Google, which has the conversation anyway.
- The stop after an unasked step comes after that step. It limits a broken client to one.
- The rules rest on how two clients behave today. The tests in the repository use scripted clients, so a new version of a real one needs the night played again with it.

## Amendment, 2026-12-26: Google runs commands in the sandbox

I planned this for 1.2.0 and included it in the 1.3.0 candidate. [ADR 0091](0091-run-the-nights-programs-in-one-sandbox.md) gives a writing Google turn the tool `run_command`, where the thread lets commands run. The rules here stay as they are, and they still refuse the client's own shell. Grok gets no commands yet.
