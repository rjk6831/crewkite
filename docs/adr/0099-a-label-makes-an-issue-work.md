# 0099. A label makes an issue work

- Status: Proposed
- Date: 2026-12-26
- Extends: [ADR 0098](0098-a-loop-works-through-a-list-i-committed.md), with work that is not in the repository

## Context

Most teams keep their work in GitHub issues. A loop that takes them one by one needs no list of its own. On a public repository, though, anyone can write an issue, and its author can change it at any time. A run that nobody watches would then do what a stranger asked for.

So the text of an issue can never be the order. Somebody I trust has to give it, for the words that stand there at that moment.

## Decision

A loop can take its work from the open issues of one repository that carry one label. Each run does the oldest issue that counts. An issue counts when all of this holds:

- A person put the label on, and GitHub says that this person can write to the repository now. A label from a bot or from a triage role does not count.
- The title and the text have not changed since the label.
- Nobody but that person changed them in the ten minutes before it.

The recipe names the repository and the label, and I save it like any other recipe. One label starts one run in a project, whatever came of the run. To run an issue again, somebody takes the label off and puts it back on.

The run gets the title and the text as a quote in a fixed request. Comments are not read. The issue sets no permission, path or command. CrewKite reads GitHub through the person's own `gh` sign-in and writes nothing on an issue. A pull request that Landing opens names the issue, so GitHub closes it at the merge.

## Why

Labels are how teams already sort their issues, and GitHub lets only people with a role in the repository set them. GitHub also records who set a label and when it was, which a comment such as "go ahead" would give me only with more parsing.

The ten minutes are for a page that has been open for a while. I read an issue, the author swaps the text, and I label what I no longer see. CrewKite can't know what was on my screen, so it asks for a second look. Ten minutes is a guess.

CrewKite reads the list first and then the one issue it wants, with its text and its events in one answer. It judges that answer again. A change between the two reads costs the run, and the text the run gets is the text that was judged.

I left out webhooks. They would need a server that GitHub can reach, and a loop on a timer does not.

## Consequences

- Fixing a typo in a labelled issue takes it out. The note on the loop says so and names the issue.
- The text is what GitHub calls the body as text. Links lose their address and code loses its fences. A folded section counts too, also when the person who labelled it never opened it.
- Someone with write access can give the loop work, within the permissions of the recipe. So can a program that is signed in as that person.
- An issue stays closed when its merge is taken back at night. The morning report names the change, and I open the issue again myself.
- A failed run does not try its issue again.
- GitHub is asked at each start. When it does not answer, that start is passed over.
- This was tested against a pretend GitHub. No run has read the real one yet.
