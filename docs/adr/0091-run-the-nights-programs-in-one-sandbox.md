# 0091. Run the night's programs in one sandbox

- Status: Proposed
- Date: 2026-12-25
- Amends: [ADR 0090](0090-refuse-at-once-while-nobody-is-here.md) for commands and the project's checks, and [ADR 0044](0044-thread-tools-over-one-controller-owned-mcp-server.md) for a tool that writes

## Context

ADR 0090 lets threads run while I am away and refuses every command a client cannot hold. Only the OpenAI client has a sandbox, so a thread on Anthropic could change code all night and run none of it. The project's checks did run, with my files and my network, and they run code a model had just written.

I wanted both to run. At night nobody reads a command or presses Stop, so the operating system has to say no.

## Decision

While I am away, the controller starts the project's checks and the commands of Anthropic, Google and Local in one sandbox. Seatbelt enforces it on macOS and Bubblewrap on Linux. One pinned open source runtime, `@anthropic-ai/sandbox-runtime`, writes the rules for both.

- A program in it writes in the thread's copy and in a home and a temporary folder of its own. My home folder, CrewKite's own folder and other drives are hidden, apart from the tool folders I named in the code.
- It reaches no site. I can list up to 20 on the Away page for one night, each as a name.
- Leaving tests the sandbox first. The test tries to write outside, to read a planted key and to reach the internet. If one works, or the sandbox does not start, CrewKite refuses to leave with it and says why.
- What cannot be held does not run. I can leave without the sandbox. The checks then run as they do in the day, and Anthropic, Google and Local run no commands.
- The clients stay outside with their own sign-ins. CrewKite's MCP server gets one more tool, `run_command`, on a writing turn of a thread that lets commands run. That turn is not offered the client's own shell. Local's `run` goes to the same place.
- The controller runs one command of a turn at a time, for nine minutes at most. It reads the thread's permission again at each command. Stop ends the command with the turn.
- Some files tell a client or Git what to run: `.claude`, `.mcp.json`, `.git` and five more at the top of the copy, and what they link to. No program in the sandbox may write them. CrewKite keeps them beside the copy while a turn or a check runs, puts back what changed and says so in the thread.
- A new link that leads out of the copy goes as well, unless it names a file the program could read anyway, such as the Python of a virtual environment. While I am away Anthropic's client also asks CrewKite before each edit, and CrewKite follows the path itself.
- Google's client names a tool by its server and the tool, and says no more about it. On a night turn CrewKite's server gets a new random name, and CrewKite says yes to that exact name and no other. The client starts under the rules of [ADR 0106](0106-start-google-and-grok-under-rules-of-crewkite-at-night.md), which refuse its own shell.
- OpenAI keeps its own sandbox. Grok edits files and gets no commands yet.

By day nothing changes, except in a project where changes land without me. Its checks run in the same sandbox all day, with the sites its landing rules list ([ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md)).

## Why

A command that the client starts inherits whatever the client can read, and that includes its sign-in. I tried putting the whole client in the sandbox. Anthropic's client then finds no sign-in, because the Keychain is hidden with the rest of my home folder. Opening the Keychain to a program that a model steers would give away the thing I most want to keep. With the client outside and its commands inside, no command can read the sign-in.

I looked at containers. They need a daemon and images on every computer, and a Mac then runs a Linux copy of my project with other tools than mine.

Writing the Seatbelt and Bubblewrap rules myself would mean finding each hole myself. The runtime is open source and Anthropic uses it for the same job. It is young, so I pin one version and attack it before each night.

The settings files matter because the sandbox ends where a client begins. A test could write a hook into `.claude`, pass, and have the next client run the hook with my files. By day I read a change like that before it counts. A link is the same trick with a file: the sandbox stops at it, and a client outside follows it. Claude Code before 2.1.280 judged an edit through a linked folder by the path as it was written.

I ran Google's client once with two servers that had a tool of the same name. It asked before each call and joined the server and the tool with an underscore, which both names may hold. A server called `crewkite_x` could then pass for mine. With 64 random bits in the name, made for the turn, nobody can have set up a server that matches. An answer to the wrong call would run something outside the sandbox.

The name only helps while the client asks, so the rules of ADR 0106 come first. Without them Google would follow the rules in my own settings, and one that allows commands would run them with my files.

## Consequences

- A thread on Anthropic, Google or Local can build and test at night. A thread on Grok still depends on the project's checks.
- A build that downloads packages fails until I list the site. The Away page names each site that was refused.
- A listed site can receive what a program in the sandbox can read, which is the project's code. I list a registry and never a site where anyone can post.
- A program can still read files outside my home folder and other drives, such as those in `/tmp`. On macOS it can also call servers that run on the same computer.
- A model cannot change the client settings of a project at night. That work waits for the day.
- Linux needs Bubblewrap, `socat` and `ripgrep` installed. Windows has no sandbox yet, so there I leave without it.
- On macOS a program that leaves its process group can run on after its command. It stays in the sandbox, and CrewKite does not see it.
- An error in the runtime, in Seatbelt or in the Linux kernel is an error in this sandbox.
- The tests use scripted clients. I have not yet run a night with a live provider, or with the installed app.
