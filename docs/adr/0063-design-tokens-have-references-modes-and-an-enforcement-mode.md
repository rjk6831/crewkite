# 0063. Design tokens have references, modes and an enforcement mode

- Status: Proposed
- Date: 2026-12-04

## Context

[ADR 0055](0055-a-project-design-system-is-one-file-in-the-w3c-tokens-format.md) gave each project one design system file with six flat groups, no aliases and no modes. Design engineers build systems another way. They keep a primitive palette, name semantic tokens after what each value is for, and change those per theme. With no dark theme in the system, the check reports every dark value as a raw color.

The W3C format has been stable since October 2025. A token can refer to another as `{group.path}`, and the Resolver module describes modes as modifiers with named contexts.

The design check also refuses Accept from the first save. A project that adopts a system has code written before it existed, so the first gates find values by the dozen and send the fixer after all of them. And the check reads only what a thread changed, so nothing shows where the whole project stands or which tokens nothing reads.

## Decision

This record amends the no-aliases clause of ADR 0055 and its no-modes consequence, and leaves that record's text as it is.

- A token's `$value` may be a reference such as `{color.green.600}` to a token of the same `$type`. The reference is the whole value. Groups nest under the six fixed groups, at most six names deep.
- One pure function in the contracts package resolves references and refuses a cycle, a missing target or a `$type` that differs, naming the token. The file's schema runs the same check.
- A tier comes from the references and is never stored. A literal is primitive, a reference to a primitive is semantic, and anything deeper is a component token.
- Modes follow the Resolver module: theme (light, dark), contrast (default, high), density (comfortable, compact), motion (full, reduced) and brand, with up to twelve brands the project names. Each modifier has a default. A context sets new values for tokens the base holds, with the same `$type`, and adds none. Modifiers apply in the order brand, theme, contrast, density, motion, and the later one wins. The base and every combination must resolve.
- The modes live in the design system file under `modifiers`.
- A save writes the lowest schema that holds the system. References, nested groups or modes make it schema 2. Without them it stays schema 1 and reads byte for byte as 0.3.0 wrote it. A schema 1 file keeps 0.3.0's rules, so a value in braces there is plain text.
- The brief lists the default modes and each other context with every other modifier at its default. The check and a save's match against old findings count a value as a token's when the default modes hold it or the file writes it, in the base tokens or in any context.
- Each project has an enforcement mode. Off runs no design check at the gate or at Accept. Report runs it at the gate, records the findings and says so in the thread, and nothing fails or goes to the fixer on its own. A finding the person sends to the fixer starts a fix step, with the same limit on fixes as a failed check. Accept runs no design check in report. Refuse is the behaviour every saved system had before. A first save starts in report, and a system saved before the upgrade keeps refuse.
- A project scan reads the style files committed at HEAD through Git, with the check's file kinds and size limits, and writes nothing. Git sizes and reads those files and no others. The scan runs when someone asks for it. It lists each value that goes around the system with its files and lines, and counts the `var()` reads of each token's CSS variable. The project's CSS copy of its tokens passes where it declares them.

## Why

ADR 0055 ruled out aliases because every reader would resolve a graph and handle its errors. I kept the concern and put the graph in one function that the editor, the brief, the check and the scan all call. A cycle is refused when the file is parsed, so no reader meets one. In return a theme changes one semantic token and everything that refers to it follows. The brief still states each value plainly and names its source, so a model never follows a reference.

A stored tier could disagree with the references beside it. Reading it from them means a file cannot claim a tier it does not have, and a project that stops at two tiers needs no labels.

The Resolver module can point at separate token files. One file means one version hash covers every value a turn could see, and a save can never land half a theme. A converter can split it for a tool that wants that. The other four modifiers are fixed because the check and the editor need to know what a dark theme is. Brand is the one a project names.

A context adds no token, so every combination has the same paths and the nearest token the check suggests exists in every mode. Contrast and motion apply late so that accessibility wins over a brand's color.

Resolving every combination would mean up to 192 sets. Every value a combination resolves to is one the file writes, in the base tokens or in a context, so matching against those misses no combination and costs one pass over the file. The default modes come first so that a near value names the token a reader uses there.

The lowest schema keeps a system that uses nothing new readable by 0.3.0, which refuses a schema 2 file at its schema key and never reads half of one.

Report comes first because a system adopted over old code finds values by the dozen, and refusing from the first save would make people turn it off. A project that saved a system under the old rules chose refuse, and loosening its gate without asking is worse than a hard start. Off is for a project that wants the brief and no check. In report a check at Accept could refuse nothing, so it would only cost a wait.

The scan reads HEAD because the working tree may be halfway through an edit, and HEAD is what a thread's copy starts from.

## Consequences

- A hand-edited file with a cycle reads as invalid, with the token named, until someone fixes it.
- A reference inside a composite, such as the color of one shadow layer, is refused for now.
- 0.3.0 refuses a schema 2 file.
- A near value seen only in another mode names the token that writes it, which can be a primitive.
- A project in report can accept values that go around its system. The project's findings list shows them.
- Usage counts `var()` reads only. A Tailwind class that reads a theme variable counts nothing.
- Migration 028 adds the enforcement column, refuse for existing rows, and an index on findings by project.
- The editor keeps a system's modes as loaded and cannot change them yet.
