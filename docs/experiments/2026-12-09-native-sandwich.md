# Experiment: Meowcode as the environment around a sealed upstream

Date: 2026-12-09. Status: thought experiment, not built. The probes that would test it are listed at the end.

## Why

From 2.1.339 upstream ships as a Bun `--aot` binary: the program is native machine code, with no JS source or
bytecode in any channel (`2026-12-09-aot-upstream-options.md`). The fork's method until now was to extract the
JS, name it, patch it by shape and rebuild. That method ends at 2.1.337, the last release with JS.

The options report looks for new places to put JS: preload, mods, a gateway. This note asks a different
question. Upstream stopped being JS, so the fork should stop depending on upstream's language at all. Treat
upstream as a sealed appliance, and build Meowcode as the environment it runs in.

## What a sealed binary still exposes

Checked on the 2.1.340 linux-x64 binary:

- **The C library.** It is dynamically linked against glibc (`ldd`: libc, libpthread, libdl, libm, librt), so
  an `LD_PRELOAD` library sees every call it makes into libc. BoringSSL is inside the binary and not exported.
- **The network.** Its strings include `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and
  `NODE_USE_SYSTEM_CA`. A local proxy with a CA the binary trusts sees all of its HTTPS traffic. That still has
  to be confirmed by a probe (see below).
- **The terminal.** The whole interface is ANSI output to a terminal.
- **The mod contract.** A typed hook interface (`claude-code.d.ts`): 61 events and about 90 calls.

Each of these changes far more slowly than minified JS did: syscalls and libc, the public Messages API, the VT
protocol, and a published type contract.

## The idea: four layers around upstream

| Layer | Mechanism | Depends on | Carries |
|---|---|---|---|
| Above | A terminal compositor. Upstream runs in a pty that Meowcode owns. Meowcode keeps a virtual screen and draws its own layers over it. | VT/ANSI output | Rebrand of every visible string, the cat roaming the whole screen, dialog dimming, recolouring, extra rows, our own keys. These are the things the mods-only plan loses. |
| Beside | An HTTPS proxy plus the provider gateway. It routes on the model named in each request body: Claude requests pass through, GPT and Gemini go to the existing translators. | The public Messages API | All GPT and Gemini work, with no hook inside upstream. Also cache-key control, prompt and system edits, a telemetry filter and cost accounting. |
| Below | An `LD_PRELOAD` shim plus landlock and seccomp. | Linux syscalls and libc | A yolo guard enforced by the kernel rather than by matching command text. Redirected config paths, virtual settings, skills and `CLAUDE.md` files, and control of every process upstream starts. |
| Inside | Mods, only for what the engine alone knows. | The typed mod contract | Subagent launch decisions, tool judgements, model picker rows. |

There is also a last resort: native patching. Functions in the AOT image can be located by matching the strings
they share with 2.1.337's JS, the way game mod loaders find functions by pattern. The match has to be redone
for every release, so it is fit only for small toggles. The obvious one is the `minVersion` remote kill switch.

Meowcode would become one native program, written in Rust for example. It holds the compositor, the proxy and
gateway, the shim and the bundled mods, and it starts a pinned upstream release.

Updating stops being a rebuild. It becomes: fetch, run the sandbox tests, pin. Nothing parses or names
minified code any more.

## Why this over mods alone

Mods are upstream's interface on upstream's terms. Organisation policy can switch them off, and they still
change from release to release.

The other three layers sit on interfaces we own: the terminal, the network and the operating system. Upstream
cannot take those away without breaking itself.

The largest piece of value, GPT and Gemini, moves entirely into the proxy. It then needs nothing but the public
Messages API.

## Risks and fallbacks

| Risk | Fallback |
|---|---|
| A later release pins TLS certificates, so the proxy is no longer trusted. | Route through mods instead (`http.fetch` rerouting was proven offline on 2.1.340). |
| A later build links statically, so the `LD_PRELOAD` shim no longer works. | Landlock and seccomp still apply. |
| An interface redesign breaks the compositor's text matches. | Rebranding by substitution survives most redesigns; anything tied to screen positions needs upkeep. |
| The terms of service on intercepting the client's own traffic. | It is the owner's own account and traffic. Review this before any public release. |

## Probes that would test it

Each runs in the no-network sandbox from `aot-probes/sbx/run.sh`, with no login and a temp HOME and config:

1. **Network.** 2.1.340 trusts a CA given through `NODE_EXTRA_CA_CERTS` or `SSL_CERT_FILE`. Its requests,
   pointed at a local TLS fake of the API through `HTTPS_PROXY`, arrive at a local proxy, which forwards them.
2. **Terminal.** A minimal compositor (a pty plus a vterm) runs 2.1.340. It rewrites "Claude Code" to
   "Meowcode" across the whole screen and draws one overlay glyph.
3. **System.** An `LD_PRELOAD` shim sees 2.1.340 start a shell and blocks `rm -rf` on a test directory.
   Landlock confines writes to the working directory.

## Decision so far

Parked. The near-term work stays on the source pipeline: port to 2.1.337, polish, and publish the fork. Revisit
this design when 2.1.337 is too old to use, or before the mods-based plan in the options report is started.
