# 0093. One pass lets changes land for one night

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) for the hours when nobody is here

## Context

Rules that let changes merge count after a yes in the window, and the controller that gets the yes keeps it in memory. By day a restart asks again, which takes a second. At night nobody answers. One crash at eleven then holds every finished change until morning.

A yes in a file would survive the crash. Any program of mine could write that file, so the yes would prove nothing.

## Decision

A night pass is one yes for one time away. I give it on the Away page as I leave.

- It names projects, and none is picked for me. For each one it holds a hash of the landing rules I saw. When the rules change in any way, the pass no longer covers that project.
- It can name loops. The work of a named loop lands although the rules keep scheduled runs out. It holds a hash of the loop as well, so a loop that is saved again is no longer the one I named. Other loops stay out.
- It ends at the time I set, which is no later than the end of my time away. It also ends when I return. A landing under way is then held at its next step, unless I gave the project its yes by day.
- Only the window opens a pass. A system dialog shows the destination and the loops for each project and says whether a merge can deploy or be taken back. The names come from the controller. On a Mac with Touch ID I confirm with my finger after reading that list. A terminal can end a pass and cannot start one.
- The controller keeps the pass in memory.
- The app keeps a copy in its own memory. When the controller died and the app started a new one, the app gives the pass back. The new controller holds it against my time away and the rules as they are then.
- Finished work that only waited for the yes starts when the pass opens or comes back. A change that a restart cut off starts again three times at most.

The pass changes who is asked. The rules, the review, the checks, the sandbox, the limits and the line stay as they are. A pause holds a project with a pass as it holds any other.

## Why

I looked at a signed pass in the system keychain. On Linux and Windows, any program I run can ask for that key. On the Mac the app would have to be the only one allowed to read it, and I have not tested that. Memory in two processes covers the crash that happens, which is the controller's.

I also looked at a pass with no list, for every project where landing is on. It is one click less. The list makes me read what may merge tonight, and a project I switched on last month does not come along.

## Consequences

- When I quit the app, the pass ends with it. So does a restart of the computer. Finished work then waits for me. When the app crashes, the controller goes on and keeps the pass.
- A program that runs as me can read the memory of another one on some systems. That is no weaker than the yes by day, which lives there too.
- A pass over rules that allow a lot allows a lot. It adds nothing to them but the loops I name.
- I have to read one more question before I leave. Touch ID has room for a short reason, so on those Macs I see both the question and the fingerprint prompt.
