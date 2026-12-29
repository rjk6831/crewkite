# 0095. A new package lands when GitHub knows no hole in it

- Status: Proposed
- Date: 2026-12-26
- Amends: [ADR 0087](0087-a-change-lands-without-me-only-inside-rules-i-saved.md) for dependencies

## Context

ADR 0087 gave dependencies two settings. They wait for me, or they land like any other file. Weekly updates are work I would like a loop to finish at night, and letting every package in is too much for that.

GitHub reads the manifests and lock files of a repository and keeps a list of security advisories. Its [dependency review](https://docs.github.com/en/rest/dependency-graph/dependency-review) says which packages differ between two commits, and which of them an advisory names.

## Decision

Dependencies get a third setting between the two. A change to them may merge if GitHub knows no hole in what it adds.

- CrewKite asks right before the merge, about the base it was checked on and the commit that merges. A change that takes in a new base is asked about again.
- An advisory of any severity on an added package holds the change and names the package.
- No answer holds it as well. So does an added package that GitHub did not name.
- CrewKite reads the lock file too, and it reads two kinds: `package-lock.json` of version 3 and `pnpm-lock.yaml`. Every entry a change touches has to name the package it fetches. The address has to be that name and version in a registry the file used before, or npm's own, and there has to be a hash that belongs to no other package. An entry it cannot match waits for me.
- In npm's file a package waits if it starts to run a program when it is installed, or if the programs it installs change their names or files. npm runs and links what the lock file says.
- A changed `package.json` may ask for plain versions only, and a lock file in the same change has to ask for the same. Overrides, workspaces and the version of the package manager wait.
- Every other lock file waits, and so do vendored folders. Below a merge the setting means wait for me, because GitHub does not have the commit yet or I read the pull request.

The default stays wait for me.

## Why

An advisory goes by the name of a package, and a lock file can put other code behind that name. I tried it with npm. A lock file that says `left-pad` and gives the address of `ms` installs `ms` in the folder of `left-pad`, and `npm audit` finds nothing. The address stays on npm's registry, so a rule about new sites does not see it. A lock file can also link any file of a package as the program a check runs.

So the list of packages has to come from a reader that refuses what it cannot match. CrewKite now has one of its own, and GitHub's is the second opinion. Every package on CrewKite's list needs GitHub's answer.

I looked at reading more kinds of lock files. Each one needs a reader this strict, and I use npm and pnpm myself. The others can follow.

I also looked at holding only for high severities. An update that brings in a known hole is rarely the update I wanted, and I can still accept it in the morning.

## Consequences

- A package that turned bad today has no advisory yet. A rule about the age of a version would catch more of those, and GitHub's answer does not hold the age.
- GitHub answers for a private repository only with GitHub Advanced Security. Without it the setting holds every change to a dependency.
- A new package can bring in a deep one with an old, minor advisory, and the change then waits.
- Install with `npm ci` or `pnpm install --frozen-lockfile`. A plain `npm install` may fetch packages the lock file does not list, and nobody asked GitHub about those.
- Some honest updates wait, such as a new major version that moves its program to another file, or a package that installs another one under a name of its own.
- The hash is not compared with the registry's. A wrong one fails the install.
- The readers have followed lock files that npm and pnpm wrote. GitHub's side has run against a pretend GitHub only.
