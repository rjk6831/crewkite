# 0105. Hold a release for security and switch off what is not ready

- Status: Accepted
- Date: 2026-12-26

## Context

I want CrewKite to keep moving. 1.1.2 lets threads run while nobody is here, and I wanted it out quickly.

My own testing before the release found security problems. Some had a fix that was ready. For others, the only safe answer I had in time was to switch a feature off.

I could ship on the day I wanted and fix the rest later, hold everything until every feature worked safely, or hold for the fixes and ship with some features off.

## Decision

I slow down for security, then ship what is safe.

- The release and its test nights wait for the security fixes.
- A feature I cannot make safe in time ships switched off. In 1.1.2, Google and Grok take no turns while the person is away. A project's own `.codex` settings do not count in CrewKite. Its `AGENTS.md` still does. Google does not start on a project that has its own Google hooks or servers committed, until CrewKite can ask about them.
- The website and the README say what is off. The changelog lists the security fixes.
- I bring each feature back as soon as I can turn it on safely. How it works can change if that gets it there.

## Why

I want to keep the momentum, and I slowed down here because security comes first. CrewKite runs programs on a person's own computer, and at night nobody is there to press Stop. A known gap is worse there than a missing feature.

Shipping on the day and fixing later would have left that risk with the people who install it. Waiting for every feature would have kept the finished fixes from them for longer. Switching three things off lets the rest go out.

## Consequences

- 1.1.2 comes out later than I wanted.
- A person who uses only Google or Grok gets no work done while they are away. With another provider connected and handoffs allowed, that provider takes the work.
- A project that keeps settings in `.codex` loses them in CrewKite for now. It has to carry what matters in `AGENTS.md`.
- A project that has its own Google hooks or servers committed cannot use Google in CrewKite for now.
- The notice stays up until all three are back.
