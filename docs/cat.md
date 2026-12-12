# The cat

Meowcode has a cat. It lives in your terminal and reacts to what the model is doing. It is about 5,000 lines in [`customize/added/src/meow-pet/`](../customize/added/src/meow-pet/), more than the whole naming toolchain, and none of them were strictly necessary.

<p align="center"><img src="assets/cat-strip.svg" alt="Eight frames of the pink pixel cat: asleep with a z, grooming, sitting with a heart, alert, two walking frames, and sitting in sunglasses" width="820"></p>

The art is the 1990 neko sprite: Masayuki Koba's xneko, as carried on in Tatsuya Kato's oneko, which is public domain. [`tools/neko/neko-sheet.py`](../tools/neko/neko-sheet.py) turns the original frames into grids of roles, such as outline, fill and eye, and adds a collar and a bell on the way. At runtime [`neko.js`](../customize/added/src/meow-pet/neko.js) paints those roles in your theme's colours at a whole-number scale, so the cat stays as crisp as the original 32×32 art. The strip above was painted by the same code, through [`tools/screens/sprite.js`](../tools/screens/sprite.js).

## Three ways to draw a cat

<p align="center"><img src="assets/cat-kitty.gif" alt="The cat in a kitty window, pacing while the model works" width="760"></p>

**In kitty**, Ghostty, WezTerm, Konsole or any terminal that answers the kitty graphics probe, the cat is a real image placed over the text at pixel precision ([`kitty-view.js`](../customize/added/src/meow-pet/kitty-view.js)). It can stand on top of a block of text or the prompt box and walk across it, so a full screen doesn't hide it.

**With sixel graphics**, in foot, xterm, Windows Terminal, iTerm2, mlterm, VS Code's terminal and tmux 3.4 or later, it is the same picture drawn as a sixel image ([`sixel-view.js`](../customize/added/src/meow-pet/sixel-view.js)). The terminal says so in its answer to DA1, a query the renderer sends anyway. A sixel image lives in the cells it covers: text written there wipes it and a scroll carries it along. So this cat only stands on blank cells, and before the next frame moves it or changes what is under it, its old picture is erased with ECH. The frame is then written, scrolling if it has to, with no cat in it to leave behind, and the cat is drawn again after it.

**Everywhere else**, such as Alacritty, GNOME Terminal and the Linux console, it is the same cat in block characters ([`cell-view.js`](../customize/added/src/meow-pet/cell-view.js)), drawn only on blank cells so it never covers anything you need to read. The neko art needs its full 32 pixels to read as a cat, which in text cells would be fifteen columns by fourteen rows, so the text cat is the mascot's smaller drawing instead.

<p align="center"><img src="assets/text-terminal.svg" alt="The Meowcode welcome screen with the cat drawn in block characters, asleep above the prompt, a small z floating over it" width="700"><br><sub>The welcome screen in a terminal without kitty or sixel images.</sub></p>

## What it does tells you something

The cat's behaviour follows the session, so a glance at it tells you what is going on:

| The session | The cat |
|---|---|
| the model is working | paces, or sits and watches |
| a Bash command starts | pounces |
| Read or Grep | reads along |
| Edit or Write | paws at the keys |
| a turn ends well | stretches |
| an error | startles |
| a permission question waits for you | sits by the prompt with a `?` |
| nothing for a while | sleeps |

While you type it only does calm things and watches the cursor. A prompt that says its name or "meow" brings it over. In fullscreen, where the terminal reports the mouse, you can click it to pet it, drag it to carry it, click empty space to send it somewhere, and click the yarn to knock it along.

<p align="center"><img src="assets/cat-command.svg" alt="The /cat command naming the cat Miso, petting it, rolling it a yarn ball, and asking how it is" width="700"></p>

`/cat` says how it is and where it is. `/cat pet`, `play`, `treat`, `name <name>`, `nap`, `wake` and `come` do what they say, and `off` and `on` apply to the current window only. `/config` has a "Cat" row with four settings: off, calm (never walks), adaptive (the default) and lively. `MEOWCODE_CAT=off` turns it off for one run. With reduced motion it stays in place, and with a screen reader there is no cat.

It has a mood, energy and a bond with you, kept across sessions in `meowcode/pet.json` in the config directory ([`mood.js`](../customize/added/src/meow-pet/mood.js)). Nothing it feels goes down because you were away, so there is nothing to keep up with.

## One cat per machine

Open five Meowcode windows and you still have one cat. One session, the keeper ([`keeper.js`](../customize/added/src/meow-pet/keeper.js)), runs it: the brain, the clock it ticks on and `pet.json`. Every other session is a view that reports its window and draws whatever part of the cat is inside it, so nothing is handed over and nothing is doubled.

The keeper is whichever session first binds a Unix socket in `$XDG_RUNTIME_DIR/meowcode`, a directory only you can enter. Views talk to it in newline-delimited JSON. When the keeper's window closes, another session binds the socket and the cat carries on from where it was. Without `$XDG_RUNTIME_DIR` the sessions can't meet, and each keeps a cat of its own.

```mermaid
flowchart LR
  K["keeper<br/>(brain, clock, pet.json)"]
  V1[view: window 1] <-->|NDJSON over a Unix socket| K
  V2[view: window 2] <--> K
  V3[view: window 3] <--> K
  H[(Hyprland:<br/>window positions)] -.-> K
```

The brain ([`brain.js`](../customize/added/src/meow-pet/brain.js), [`behaviors.js`](../customize/added/src/meow-pet/behaviors.js)) picks what to do from the session's events and its mood. The gait ([`gait.js`](../customize/added/src/meow-pet/gait.js)) and the body ([`body.js`](../customize/added/src/meow-pet/body.js)) turn that into frames and positions: walking, hopping onto a ledge, climbing, falling.

## Walking between windows

On Hyprland the keeper knows where every window is ([`hypr.js`](../customize/added/src/meow-pet/hypr.js)), so each window becomes a room in one shared desktop.

- When two windows on a visible workspace sit side by side, the cat walks off the side of one and into the next. It is half in each while it crosses, and it walks over the gap between them, terminal margins included.
- Where the next window's floor is too high to hop up to, it claws up the side and leaps across.
- Where one window sits on top of another, it drops through the upper one's floor into the lower one, and climbs back up the side.
- Look at another window for a second and it sets off for it, through the windows in between. If it was asleep, it gives you a few seconds more, then gets up with a stretch.
- The window it left shows paw prints toward where it went, for a minute.

A window it can't walk to, on another workspace or on a desktop that isn't Hyprland, gets the cat through the door instead. Focus that window for a few seconds and the cat leaves the old one and comes in on the floor. `/cat come` calls it at once. Each session finds its own window by setting the terminal title to a short token for a moment.

A session that needs you, such as one with a permission question, pulls the cat over to sit by that prompt, and it stays there until the session has its answer.

## When something goes wrong

Anything that fails in the cat hides it in that window for the rest of the session and writes one line to `meowcode/cat.log`. If the keeper fails three times in a minute, the cat stops in every window until you log out or turn it off and on in `/config`. The rest of the program never waits on the cat.

## Testing a cat

The cat is tested like the rest of the TUI, under a pty with the screen read back as cells, plus a check during verify that the built binary draws it at all. For screenshots, `MEOWCODE_CAT_SCRIPT` names a file of timed events that replaces what the session would tell the cat. The cat then runs on a private keeper that starts fresh and saves nothing, so a capture never touches your own cat. The screenshots in these docs come from [`tools/screens/capture.js`](../tools/screens/capture.js), which uses exactly that.
