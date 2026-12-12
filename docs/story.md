# How it got here

Meowcode took about two months, from October 7 to December 12, 2026. This is the short version, in the order things happened, with the parts that went wrong left in.

## October 7–8: a readable tree

It started with a cosmetic wish: a pink cat in place of the orange mascot and a pastel theme. The release is a single binary of a few hundred megabytes, most of it minified JavaScript, so changing anything meant reading it first.

The first two days built the naming toolchain that is still in [`tools/deminify/`](../tools/deminify/): a babel pass that only changes layout, a renamer that checks every rename for captures, and string and property fingerprints that must come out of every file unchanged. A stress test renamed 490,000 bindings to a pool of ten names to force collisions on purpose. The fingerprints held and the binary still worked.

Then models named the code. The first readable tree, release 2.1.288, got 550,499 bindings renamed across 2,167 modules, with the names proposed by Gemini 3.8 Flash, by GPT-6 Luna through Codex and by a third model through OpenCode Zen. Anthropic's CLI was first made readable by its competitors' models, which still seems funny.

The same days produced the first nasty bug. Bun reads files that start with `// @bun` as Latin-1, so an identifier like `español` decoded to UTF-8 turned into mojibake and the module stopped parsing. It had been blamed on a code formatter. Every file the pipeline writes has been pure ASCII since then.

## October 12–17: from edits to a pipeline

The first fork was an edited tree. That works until the next release, which re-minifies everything and moves files around. So the edits became [patches that anchor on shape](patching.md), and the work became a pipeline: fetch, name, customize, build, verify, install.

The first release through it, 2.1.296, came out with 801 "Claude Code" strings still in it. The brand gate that fails a build on any leftover exists because of that.

Naming every new release with a model was slow and cost money, so names started traveling by code shape instead: statements hashed with their names taken out, paired across releases, aligned token by token, with each binding taking the name most of its tokens vote for. [naming.md](naming.md) has the details. Carrying 2.1.288 to 2.1.296 took 236 seconds. After moving every babel pass onto all cores, largest modules first, it took 165, and today a release lands in about a minute and a half.

On the 16th, release 2.1.301 broke the build by doing something ordinary: it split a chunk in two. The mascot imported React from a file that, in the new release, held the clipboard code instead. A look through the patches found seven that opened their file by last release's path. They now find files by content, and the lesson became [the drill](patching.md#the-drill), which moves every file the fork touches on purpose and demands that the build still works. The patches as they were the day before failed it seven times.

## October 18–28: the things you'd notice

- **Yolo mode** (18th). Upstream's bypass-permissions mode, renamed, with a guard that reads shell commands the way the shell would and refuses only what would wreck the machine.
- **Subagent control** (20th–21st). The model picks each subagent's context, model and effort, from a guide in the tool description, inside caps you set. A prompt check sends back the prompts that shout or say nothing. [subagents.md](subagents.md).
- **Repair** (24th). When a release moves an anchor, an agent fixes `customize/`, the full gates run on the fix, and a second agent reviews it before anything is committed.
- **Bytecode** (28th). The fork's binary took about 900 ms to answer `--version`, because it parsed the whole program at every start. Upstream's answers in about 10 ms, because it ships bytecode. With bytecode the fork's answers in about 50 ms, and verify now fails any build slower than 300 ms.

## October 28 – November 4: the cat

The cat began as a mascot with poses and grew into a small program of its own, about 5,000 lines. It draws the 1990 neko sprite as kitty images above the text, or in block characters where kitty graphics aren't available. One keeper process runs it for every window on the machine, over a Unix socket. On Hyprland it walks from window to window, drops through floors and climbs sides.

None of this was necessary, and the cat is bigger than the effort router. [cat.md](cat.md).

## November: settling in

`/rewind last` arrived on the 13th. The effort router took most of the 23rd. Before it was allowed to change anything, an offline replay of 400 recorded steps against a stronger model's labels picked its defaults. It ships off, with a shadow mode for watching it decide without letting it act.

On the 24th the subagent guide stopped being hand-written. Its model entries are now generated from Anthropic's public docs, and only the benchmark scores are kept by hand, each tagged with the exact model it was measured on.

## December 1–12: other providers, and the end of the road

In the first week of December, GPT and Gemini models joined as main models, behind a seam that makes them look like the Messages API to upstream. Most of the effort went into keeping the prompt cache intact, since a translation that changes one byte of an old message makes every request pay full price. [providers/README.md](providers/README.md).

On December 9, the newest release made the pipeline do something silly. Upstream had started building with Bun's `--aot` flag, so the binary's JavaScript records were empty. Extract happily wrote 0-byte modules, names named nothing, customize failed every patch, and the pipeline started a paid repair agent to fix patches against empty files. Extract now checks for that first and stops.

There is no JavaScript left to patch in those releases, so Meowcode is pinned to 2.1.337, the last release that has it. [The investigation](experiments/2026-12-09-aot-upstream-options.md) covers what an AOT binary still exposes and what could come next.

Publishing the repo raised one more problem. The named trees had always lived on a local branch that holds upstream's code and can never be public, so a fresh clone would have had nothing to carry names from. The answer, on the 11th, was the names map: 892,059 names and paths for 2.1.337 and nothing else, 13.4 MB. Replayed in a clean container, it gives the same tree, down to the git hash, with no model involved.

## What stuck

- **An assert message is the documentation.** When a release moves something months from now, the message is all the next person gets, so it says what the patch expected and where it looked.
- **Break it on purpose.** A reshuffle simulated on every build costs about a minute. Finding the same bugs one release at a time costs far more.
- **Pay for a model once.** Cache answers by prompt hash, name things in a fixed order, pin the parser, and an expensive pass becomes a file anyone can replay.
- **Check what a person would see.** A binary can start cleanly and still draw the wrong mascot, so verify reads the screen.
- **Leave room for a cat.** Nobody needs one, and it keeps the project fun to work on.
