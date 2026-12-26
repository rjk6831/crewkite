# Leaving threads running

I start long work in the evening and read it in the morning. Before this, one question at eleven at night held a thread until I came back. So did a crash, a sleeping computer or a window I closed out of habit.

Away tells CrewKite until when nobody is here. It is a page in the sidebar. I pick the time I am back, at most 24 hours ahead, and choose Leave. [Proposed ADR 0090](adr/0090-refuse-at-once-while-nobody-is-here.md) records the decision.

## What changes while I am away

| Before | While I am away |
|--------|-----------------|
| A question waits until I answer it. | CrewKite refuses it at once. The model hears that nobody is here and goes on without that step. |
| Under Allow all, a client runs any command. | OpenAI runs commands inside its sandbox, with no network and no way out of it. The other clients have no sandbox yet. They edit files, and in Balanced and Glide they run commands that only read the copy. Every other command is refused. |
| Google and Grok take turns like any provider. | Google and Grok take no turns until I am back. With Continue on another provider on, the next provider that can take the work goes on with it. If it is off or none can, the turn stops and waits for my Retry. A side question and a role I gave an API connection never move. |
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
- The provider. On OpenAI, a thread on Allow all, or one where I allowed commands, also runs builds and tests in the sandbox. In Balanced and Glide a command that only reads inside the copy still runs on the other providers.
- The project's checks. CrewKite runs the ones that are on after each reply that writes, and the crew fixes what they find. That is how a thread on Anthropic or Local is tested at night. A check runs outside the sandbox, with my files and my network, and it runs code a model just wrote. I leave checks on at night only for a project where that is fine.

A thread that already runs a command when I leave finishes that command, and a reply from Google or Grok that already runs finishes. The rules hold from the next one.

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
- A model can hear the refusal and stop early. The Anthropic client passes the reason on with the refusal. The other clients hear it at the start of a turn.
- There is no command for it in the CLI yet.
