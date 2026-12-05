# Runner diff read cost (#1440)

Bench for the runner's changes reads (spec 03 section 6.10), cut out of the #1416 PR because that PR does not change the runner. The script is `scripts/bench-changes-read.ts`, on this branch.

## What it measures

One checkout built from real git repositories (nothing fakes git): 300 TypeScript files on `main` with an `origin` remote, then a feature branch with 60 changed files and 5,118 changed lines. Part of the change is committed, part is left in the working tree. One file changes about 3,000 lines. It times `readChanges`, `readFileDiff` for one file, for all files one after the other, for all files 4 at a time (as the client does), and `readChangeTotals`. It also counts the git processes each read starts, by counting `Bun.spawn` calls that run `git`.

## Numbers

| Read | Time | git processes |
|---|---|---|
| `readChanges` | 59 ms | 12 |
| one `readFileDiff` | 40 ms | 12 |
| all 60 diffs, 4 at a time | 556 ms | 720 |

Each `readFileDiff` pays for its own snapshot of the working changes, so 60 files cost 60 times the 12 git processes. That is the case for a batched read.

## Run it

```
bun scripts/bench-changes-read.ts [--out <file>]
```

The table goes to standard output. The JSON goes to `--out` when given. Everything the run creates is in the system's temporary directory and is deleted afterwards. Timings depend on the machine and its load: compare two runs on the same machine, and use the process counts as the stable number.
