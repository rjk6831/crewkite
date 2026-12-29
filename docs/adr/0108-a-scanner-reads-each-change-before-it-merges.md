# 0108. A scanner reads each change before it merges

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) with one more gate, [ADR 0097](0097-my-own-programs-can-stop-a-landing.md) with a program that also gets the files

## Context

A password or a key that reaches the remote is out, whoever merges later. The review is asked to look for one, and a model can miss it. Projects that care have a scanner of their own. With hooks alone I could forget to name it, and a landing would look the same as one that was scanned.

## Decision

- The rules name the project's scanner, one program by its full path. CrewKite saves its fingerprint and asks the same things of the file as of a hook.
- It reads every change right before the push. It gets a folder with the files of that exact commit as Git holds them, and a JSON file that describes the change.
- Exit status 0 passes. Any other holds the change. A program that is missing, changed, stuck or cannot get the files gives no answer, and that holds the change as well.
- Only that change waits. The project goes on.
- The answer belongs to one commit and its tree. A merge needs a pass on the commit that merges, so a repair or a newer base is read again. A way back at night is read too.
- A project can have no scanner. Its changes then go as far as a pull request and wait for me. The form says so under the field before anything starts, and no run asks about it.
- Gate, pull request and morning report say what it came to: passed, failed, did not run or none set up.
- What the scanner prints is not kept, because it can print the key it found.

## Why

I looked at a scanner that CrewKite brings along. It would be one more list of patterns to keep fresh, and teams have theirs with their own exceptions.

I also looked at a warning in place of a hold where no scanner is set. At night nobody reads it.

## Consequences

- Rules that let changes merge and name no scanner stop at a pull request until I name one.
- A scanner that needs a line of options has to be a small script.
- The program runs as me and outside the sandbox. It reads files a model wrote, so it has to be one that does not run what it reads.
- A project with symbolic links or submodules gets no answer. Landing holds those before the scanner already.
- An update of the scanner holds every landing until I save the rules again.
