# Testing

Meowcode's tests follow one rule above the others: no test may touch your real config, your keyring or a real provider. A good part of `test/support/` exists to enforce it.

There are 125 test files with about 2,350 cases. Some test pure functions, some link upstream's own functions out of a generated tree, and some drive the built binary in a terminal.

## Running them

```
(cd tools/deminify && bun install)
bun test --parallel=3 test/
```

`--parallel` gives every file a fresh global. Several files stand in for parts of upstream's config, and in one shared global they would trip over each other.

What runs depends on what you point the suite at:

| Set | Runs |
|---|---|
| nothing | the pure tests: rebrand rules, the seam and translators, the cat's brain, the names map format, the pipeline's helpers |
| `MEOWCODE_SRC=<tree>` | the tests that link upstream's functions out of a customized tree, such as `src/` after `bun fork update` |
| `MEOWCODE_BIN=<binary>` | the end-to-end tests that run a built binary, some of them under a pty (those need Python with `pyte`) |

A test that needs a tree or a binary it wasn't given skips itself. CI has no upstream release, so it runs the first row and the brand rules. `bun fork build` runs the whole suite against the tree it just made, as part of verify.

## Nobody's real config

[`test/support/preload.js`](../test/support/preload.js) is preloaded into every test process by `bunfig.toml`. Before any test module loads, it replaces `CLAUDE_CONFIG_DIR` with a fresh directory under the system temp directory, then checks the value and stops the run if it isn't a temp directory. `bun test` has no exit hook a preload could use, so a small watcher process removes the directory once the test process is gone, even after a crash.

The provider tests go further. Every provider base URL defaults to a dead port on loopback, so a test that forgot to set one fails instead of reaching the internet. And the code only honours a test base URL that points at this machine, so a stray variable can never send a token anywhere.

## Linking upstream's own functions

Some behaviour can only be checked against upstream's code: how a patched function answers, whether a model id resolves. [`test/support/upstream.js`](../test/support/upstream.js) opens a generated tree once per process and finds a function by a string inside it, the same way a patch anchors. Then it links that function from its own file with stand-ins for the few leaves that would read a live session. These tests survive renames the same way the patches do.

[`test/support/patch-tree.js`](../test/support/patch-tree.js) checks patches by round trip. It takes a built file, removes every line marked with a patch's `// meowcode:` mark and the imports nothing uses any more, applies the patch again, and expects the built text back. Applying it twice must change nothing.

## Driving the real TUI

[`test/support/pty-tui.js`](../test/support/pty-tui.js) runs the built binary in a pseudo-terminal. A small Python program answers the terminal's start-up capability queries and keeps the screen with `pyte`. The test steers it over stdin and reads the screen back as text, or as cells with colour, bold and reverse.

A test waits on the screen or on the fake servers' requests, never on a fixed delay. That is what makes the pty tests stable enough to run in verify on every build.

Verify itself works the same way. Under a pty, against a throwaway config, it checks that the welcome screen draws, that the mascot is in the pink and purple gradient and not upstream's orange, that the words "Claude Code" appear nowhere on screen, and that the cat is there.

## The fake provider

[`test/support/fake-provider.js`](../test/support/fake-provider.js) is one HTTP server on 127.0.0.1 with three faces:

| Face | Stands in for |
|---|---|
| `/fake/...` | a provider with a small wire format of its own, so every rule of the provider seam can be exercised without a real one |
| `/anthropic/...` | Anthropic's API, for the binary's own Claude calls |
| `/google/...` | Code Assist, with recorded and scrubbed bodies for the model list and the quota |

Replies are scripted per face and taken in order. A reply can filter on a substring of the last user message or of the model name, and can stream events, sleep, or drop the connection halfway. Every request is recorded with its headers and body, so a test can check exactly what went out: the cache key, the header names, the bytes of an earlier message.

## The screenshots are tests too, sort of

Every screenshot in these docs was made by [`tools/screens/capture.js`](../tools/screens/capture.js) with the same two tools: the pty driver and the fake provider. Each shot is a scripted conversation, with the model's replies written into the script and the cat given a script of its own. [`tools/screens/lib.js`](../tools/screens/lib.js) turns the final screen's cells into an SVG in the theme's colours, drawing block and box characters as shapes so they line up in any font. The pty terminal says it can show kitty images and keeps the ones the cat places, so the SVG gets the image cat, and `text-terminal.svg` is the one shot taken without them.

```
TMPDIR=$(mktemp -d) bun tools/screens/capture.js        # every shot
TMPDIR=$(mktemp -d) bun tools/screens/capture.js yolo   # one
bun tools/screens/sprite.js                             # the cat strip
```

The GIF of the cat comes from [`tools/screens/kitty-gif.js`](../tools/screens/kitty-gif.js). A screen of cells can't show kitty's images, so this one opens a real kitty window on Hyprland, runs a scripted session in it against the fake provider and records the window with `wf-recorder`. The cat isn't scripted there: it reacts to the session's own searches and reads.

The sessions' throwaway homes go under `TMPDIR`, so remove that directory afterwards.

It needs a built binary (the installed one by default, or `MEOWCODE_BIN`) and Python with `pyte`. It runs with a throwaway home and config, so it never needs an account.
