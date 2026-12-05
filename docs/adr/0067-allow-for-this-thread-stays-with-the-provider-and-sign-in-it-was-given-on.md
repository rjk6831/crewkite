# 0067. Allow for this thread stays with the provider and sign-in it was given on

- Status: Proposed
- Date: 2026-12-04

## Context

A thread can move from one provider to another. I switch it, or it moves on a usage limit or when credit spending is off. A missing provider moves a plan slice by the plan's handoff rule. A crew can also run its fixer, or a plan its named builders, on other providers than the builder's, with no move at all.

Allow for this thread answers one provider's ask. It was stored as a list of tool kinds on the thread, and every writing turn got the whole list, whatever provider ran it. A command allowed while Anthropic ran was answered without a question on OpenAI after a handoff, and on an Anthropic API connection, which is another account.

Sign-out had gaps too. Signing OpenAI out in Settings left CrewKite free to start an OpenAI turn, and only the client's own refusal stopped it. The launch checked the sign-in before a wait that a scheduled step can make, so a sign-out during that wait went unseen. A handoff onto a signed-out provider was accepted and its turn failed later. After a sign-out and a new Connect, maybe to another account, every grant came back.

## Decision

- A grant is a tool kind and a route. The route is the API connection the asking turn ran on, or else its family's own sign-in. The kind is never `other`. Grants live in the thread's `grants` field.
- A writing turn hands its adapter only the grants of its own route. Builder and fixer turns on one route share them. Turns that only read get none, as before. The adapter interface does not change.
- An ask of a kind the thread allowed on another route reaches me with a line that names that route: "Asked because you allowed commands on Anthropic. Each provider and sign-in asks for itself." It names one route, so the line stays short. The option keeps its label, Allow for this thread.
- What I set for the thread stays thread-wide and is read again at each launch: the flight mode, the Permissions policy, my MCP servers' settings and the project checks I allowed. The controller runs the checks, so a command grant on any route lets Glide run them without asking.
- Ask each time clears every route's grants. A sign-out drops that route's grants on every thread: a family signed out in Settings, OpenAI found signed out by a model read, Anthropic found signed out by its sign-in check, a Google setup step or model refresh that finds the sign-in gone, Local disconnected, and an API connection I disconnect or forget, or that a check finds signed out or signed in to another billing mode. A Google sign-in that completes and a Local endpoint or auth mode change drop them too, and a new OpenAI sign-in drops them when it starts and again when it succeeds, since each may reach another account or server. Most drops share the transaction that records the change. The Anthropic check saves its result first and drops right after. A restart keeps a connection's grants.
- An Allow for this thread answered in a turn whose route was signed out while it ran applies to that one ask, even after a new Connect. The adapter hears allow once and nothing is kept.
- Signing OpenAI out is recorded the way signing Anthropic or Google out is, so a send, a handoff, a launch and a one-off draft on OpenAI are refused until Connect. A family's sign-out covers turns on its own sign-in. A turn assigned to an API connection is checked by the connection's own state, so an OpenAI API connection keeps working after the OpenAI subscription signs out.
- The launch checks the sign-in and the API connection after its last wait, directly before it builds the request and starts the adapter. Nothing runs between the check and the start. It also checks the sign-in before a scheduled step waits, so that step says signed out at once.
- A handoff onto a signed-out provider, or onto an API connection that is not ready, is refused before the thread moves.
- Grants stored before this record carry no route. They stay in the schema so those threads still parse, and nothing reads them, so each kind asks once more.

## Why

An Allow for this thread is an answer to one client signed in to one account. Another client, or the same client on an API connection, has not been allowed anything, so it asks. The settings are different. I chose them for the thread, the composer shows them, and they say nothing about one provider.

I bound grants to the sign-in and ruled out the native session. Native sessions change when I pick another model, when the writing rules change, when a session falls too far behind, and on every plan slice. None of them keeps an approval: each client's own "always" ends with the process that runs one turn. Binding to the session would add questions and protect nothing.

I added no revision counter. Every launch reads the thread as it is committed, and a change during a turn narrows what the adapter answers in the same call that commits it.

Builder and fixer share a route's grants. They write the same copy on the same sign-in, and splitting them would stop Glide at the first fix round on kinds I already allowed.

I dropped the grants stored before this record. CrewKite had no public release before 1.0.0, so the cost is one question per kind on my own threads. Guessing a route for them would carry an answer to a provider that never asked for it.

## Consequences

- A crew or a plan that runs writers on several providers asks once per kind on each of them. In Glide that can stop a chain or a slice where it ran on before.
- Allow all is not the same on every provider. OpenAI runs inside its sandbox under it and Anthropic runs with none, so an automatic handoff from OpenAI to Anthropic under Allow all widens what runs without asking. The policy stays the thread's setting and an automatic move does not narrow it.
- A sign-out does not stop a turn already running on that provider. That choice is unchanged by this record. The turn keeps answering from the grants it launched with until it ends. A Permissions policy or flight mode change after the drop narrows that turn to no grants.
- Ask each time during a turn narrows what CrewKite answers from then on. An Allow for this thread given earlier in the same turn still answers inside that turn on Anthropic and Local, which keep it in the adapter, and on Google, whose client keeps its own allow-always. OpenAI drops it. Closing this needs each of the three adapters to drop a turn's own grants when the policy narrows, and the Google adapter to send allow-once to its client and keep the grant itself, as the OpenAI adapter does. That is a follow-up.
- A sign-in changed outside CrewKite to another account that stays signed in, such as a terminal login in my own home, is invisible to the controller. CrewKite's own checks see a sign-out, never a switch from one account to another. The same holds for a connection's profile signed in again to another account on the same billing mode. Grants on that route stay until a check reads it signed out, or I sign out in Settings, or disconnect or forget the connection.
- An ask with no allow-once option, answered in a turn whose route was signed out, keeps the person's choice, so the adapter may answer that ask again for the rest of the turn. Every adapter offers allow-once today.
- The thread's JSON shape gains `grants`, so the command line's `--json` lines move to a new schema version.
