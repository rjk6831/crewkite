# Leaving threads running

I start long work in the evening and read it in the morning. Before this, one question at eleven at night held a thread until I came back. So did a crash, a sleeping computer or a window I closed out of habit.

Away tells CrewKite until when nobody is here. It is a page in the sidebar. I pick the time I am back, at most 24 hours ahead, and choose Leave. [Proposed ADR 0090](adr/0090-refuse-at-once-while-nobody-is-here.md) records the decision.

## What changes while I am away

| Before | While I am away |
|--------|-----------------|
| A question waits until I answer it. | CrewKite refuses it at once. The model hears that nobody is here and goes on without that step. |
| Under Allow all, a client runs any command. | On new turns OpenAI runs commands in its sandbox without network access. Google and Grok cannot use their own shells. Anthropic and Local can run approved read-only commands inside the copy in Balanced and Glide. |
| Google and Grok follow my own settings for their clients. | They follow [rules of CrewKite](#google-and-grok-under-rules-of-crewkite). My settings stay as they are. |
| A question about the project's checks holds the thread. | The checks do not run, and the thread says so. |
| The computer sleeps on its own schedule. | It stays awake while a thread runs, or while a loop is due before I am back. The screen can still turn off. |
| Closing the last window ends the work. | The window hides and the work goes on. Opening CrewKite again shows it. Quit asks first. |
| Work a restart cut off is marked failed. | It goes on from the last finished step, up to three times for each thread. |

The app starts a controller that died again by day as well, up to three times in ten minutes. By day that brings back the window and nothing else: work the crash cut off stays stopped until I start it again.

Leaving gives a thread nothing it did not have. The flight mode, the Permissions policy, the usage stops and the limits stay as they are. It never accepts, pushes or merges a change.

## Before I leave

The page says how many of the running threads ask about some steps. Those steps are refused, so a thread on Ask each time does little at night. [Crew and permissions](crew-and-permissions.md) lists what each policy asks about.

Three things decide what a thread gets done:

- The permission. Under Allow edits and Allow all a thread changes files in its copy without asking.
- The provider. On OpenAI, a thread on Allow all, or one where I allowed commands, can run builds and tests in the sandbox. On Anthropic and Local, Balanced and Glide permit a short list of commands that only read the copy. Google and Grok can read files without a shell.
- The project's checks. CrewKite runs the ones that are on after each reply that writes, and the crew fixes what they find. That is how a thread on any provider but OpenAI is tested at night. A check runs outside the sandbox, with my files and my network, and it runs code a model just wrote. I leave checks on at night only for a project where that is fine.

A thread that already runs a command when I leave finishes that command. A turn that already runs keeps the settings it started with, on every provider, and the rules hold from the next one. Questions are refused at once, also in that turn. The page says so above Leave.

A thread can hold project files a client acts on by itself, such as a `.codex` folder. When nobody answered for them yet, the page asks before Leave, with every file and the sign-in it counts for. Allow once appears only when a turn is waiting for your answer.

## Google and Grok under rules of CrewKite

Google's and Grok's clients follow the permission rules in my own settings, also when CrewKite starts them. What a rule there allows runs with no question. By day that is my choice. At night CrewKite starts each of the two under rules of its own, written for that turn. [Proposed ADR 0106](adr/0106-start-google-and-grok-under-rules-of-crewkite-at-night.md) records the decision.

- The client refuses its own shell, downloads and web pages. Grok's search is off too.
- It asks before it reads a file, changes one or calls a tool. CrewKite says yes to a read in the copy and to an edit the thread allows. It refuses the rest, my own MCP servers included.
- What I refuse in my own Google settings stays refused.
- An edit of a file that a coding client takes its settings from is refused, such as one in `.claude`, `.codex` or `.agents`. That work waits until I am here.
- Both clients end their reply at a refusal. CrewKite tells them to go on without that step, up to five times in a turn.

CrewKite sends the client nothing before it sees that the client took the rules. If the client then does something without a question, CrewKite stops the turn, and that provider takes no more turns that night. The one step has already happened by then.

Some setups cannot be held this way. Google takes no turns while I am away when

- its client is older than `agy` 1.6.4, or is the bundle that Connect installs
- `~/.gemini/config` or `~/.gemini/antigravity-cli` has a `hooks.json`, a `plugins.json` or a plugin with hooks
- the thread's copy, or a folder above it, has [a file the client runs by itself](providers.md#googles-own-rules-and-files). My yes by day does not change that, because no sandbox holds these files yet. A thread on a Google API connection goes on

Grok takes none when

- its client is older than 1.0.60
- `~/.grok/config.toml` has rules that refuse something, or `~/.grok` has a `requirements.toml` or a `managed_config.toml`. CrewKite cannot take those into the night yet, and it does not drop what I or my organization refused

The Away page names the reason before I leave, and the threads when their files are the reason. With Continue on another provider on, the next provider takes the work. With it off, the work waits.

While I am away, OpenAI can use only the part of a project's `.codex` settings that stays in the sandbox. I can review the files on the Away page before I leave. An answer for one thread stays with that thread. An answer for the project covers the same files on the same sign-in, even in a new thread, until the time shown. Without a saved answer, the thread goes on without those settings. [A project's own OpenAI settings](providers.md#a-projects-own-openai-settings)

## What went on after a crash

CrewKite looks at what each thread was doing when it stopped.

- A reply that was cut off runs again on the same provider. It starts from the copy as it is, with the work so far.
- A review, a round of fixes or a challenge starts again from the reply before it.
- A plan keeps its finished slices and runs the rest.

It first makes sure that the provider's old process has ended. If it has not ended after ten minutes, the thread waits for me. The same holds for a thread whose project is gone or whose provider needs a sign-in. The page gives the reason.

One case does not go on. When a restart cuts off the project checks of a thread with no crew, that thread stops there. I send a message to start it again.

## What I read when I am back

A line at the top of the window sums it up, and the Away page has the details:

- Each thread and loop that ended, with those that need a look first.
- Each question that was refused, and how often it was asked.
- What a restart cut off, and whether it went on.

The record holds the last time away. It keeps up to 100 threads and loops and 100 questions, and counts the rest. Secrets CrewKite recognizes are taken out of it, as they are in notices.

A [webhook](preview.md) still posts when a thread finishes, fails or stops, so I can hear about it before I am back.

## What it cannot do

- Closing the lid of a laptop puts it to sleep on most systems. So does an empty battery. The work stops there and goes on when the computer wakes.
- If the computer restarts, CrewKite does not open by itself. When I open it before the time I named, the work goes on. After that time it waits for me.
- The sandbox of the OpenAI client can still read files outside the copy. It writes only in the copy and the temporary folder, and it has no network to send anything over.
- Google's client searches the web with no question, also under rules of CrewKite. What it searches for goes to Google, as the conversation does.
- I tried a night with Google's and Grok's own clients on Linux, with a pretend model and a made-up sign-in. No live turn of either has run at night yet.
- A model can hear the refusal and stop early. The Anthropic client passes the reason on with the refusal. The other clients hear it at the start of a turn.
- There is no command for it in the CLI yet.
