// /cat: the living cat (meow-pet/). With no argument it says how the cat is, in its own words:
//
//   Mochi is content and has energy to spare. Pacing while the model works. Mochi knows you well.
//
//   /cat pet | play | treat      as a click on it; drops the yarn ball in; a treat (no hunger)
//   /cat name <name>             1-20 printable characters
//   /cat nap | wake              sends it to sleep, wakes it
//   /cat come                    calls it to this window
//   /cat off | on                hides it in this window only
//
// In a window without the cat, pet, play, treat, name, nap and wake say where it is.
import { getCatRuntime } from "../meow-pet/runtime.js";
import { sanitizeName } from "../meow-pet/mood.js";

const USAGE = "Usage: /cat [pet | play | treat | name <name> | nap | wake | come | off | on]";
const OFF = "The cat is off. Turn it on in /config: Cat.";

const pick = (lines, n) => lines[Math.abs(Math.floor(n * 997)) % lines.length];

function moodWords(mood) {
  if (mood > 0.6) return "is in a wonderful mood";
  if (mood > 0.35) return "is happy";
  if (mood > 0.1) return "is content";
  if (mood > -0.3) return "is a little grumpy";
  return "is having a rough day";
}
const SLEEPY = ["can barely keep its eyes open", "is ready for a nap", "keeps yawning"];
function energyWords(energy, n) {
  if (energy < 0.3) return pick(SLEEPY, n);
  if (energy < 0.6) return "is a bit tired";
  return "has energy to spare";
}
function bondWords(bond) {
  if (bond >= 0.6) return "knows you well";
  if (bond >= 0.25) return "is getting used to you";
  return "is still getting to know you";
}
const DOING = {
  sit: "Sitting.",
  watch: "Watching.",
  groom: "Grooming.",
  look: "Looking around.",
  loaf: "Loafing.",
  sleep: "Asleep.",
  wander: "Wandering about.",
  pace: "Pacing while the model works.",
  "chase-tail": "Chasing its tail.",
  "bat-yarn": "Playing with the yarn.",
  pounce: "Pouncing.",
  read: "Reading along.",
  type: "Typing along.",
  stretch: "Stretching.",
  startle: "Startled.",
  attend: "Waiting by the prompt for you.",
  purr: "Purring.",
  "chase-spot": "Chasing a spot.",
  greet: "Coming to say hi.",
};

const called = (inner) => inner?.name ?? "The cat";

function whereItIs(status, inner) {
  const name = called(inner);
  if (status?.holderTitle) return `${name} is in ${status.holderTitle}. /cat come calls it here.`;
  return `${name} is in another window. /cat come calls it here.`;
}

function statusText(status, inner) {
  const name = called(inner);
  const lines = [];
  const it = inner?.name ?? "It";
  lines.push(`${name} ${moodWords(inner.mood)} and ${energyWords(inner.energy, inner.mood + inner.bond)}.${status.holding && status.behavior ? ` ${DOING[status.behavior] ?? ""}` : ""} ${it} ${bondWords(inner.bond)}.`.replace(/ {2,}/g, " "));
  if (!status.holding) lines.push(whereItIs(status, inner));
  if (status.hidden) lines.push("Hidden in this window; /cat on brings it back.");
  if (status.broken) lines.push("Its memory file was damaged; it was moved to pet.json.broken and the cat started fresh.");
  return lines.join("\n");
}

// args: the words after /cat; runtime: the session's cat runtime (null when the cat is off);
// inner: what the cat feels (from the runtime's status)
export function catCommandText(args, runtime, inner) {
  const [sub = "", ...rest] = args ?? [];
  if (!runtime) return sub ? `${OFF}` : OFF;
  const status = runtime.status();
  inner = inner ?? status.inner;
  const name = called(inner);
  switch (sub) {
    case "":
    case "status":
      return statusText(status, inner);
    case "pet":
      return runtime.interact("pet") ? `You pet ${name}. It purrs.` : whereItIs(status, inner);
    case "play":
      return runtime.interact("play") ? `You roll the yarn ball in. ${name} is after it.` : whereItIs(status, inner);
    case "treat":
      return runtime.interact("treat") ? `${name} takes the treat and wiggles happily.` : whereItIs(status, inner);
    case "nap":
      return runtime.interact("nap") ? `${name} curls up for a nap.` : whereItIs(status, inner);
    case "wake":
      return runtime.interact("wake") ? `${name} wakes up and stretches.` : whereItIs(status, inner);
    case "come":
      if (status.holding) return `${name} is right here.`;
      return runtime.interact("come") ? `${name} is on its way.` : `${name} can't come right now.`;
    case "off":
      runtime.interact("off");
      return `${name} is hidden in this window. /cat on brings it back.`;
    case "on":
      runtime.interact("on");
      return `${name} is back.`;
    case "name": {
      const raw = rest.join(" ");
      const clean = sanitizeName(raw);
      if (!clean) return "A name is 1-20 characters: /cat name <name>";
      return runtime.interact("name", { name: clean }) ? `It's called ${clean} now.` : whereItIs(status, inner);
    }
    default:
      return USAGE;
  }
}

export const call = async (args) => {
  const words = String(args ?? "").trim().split(/\s+/).filter(Boolean);
  return { type: "text", value: catCommandText(words, getCatRuntime(), null) };
};

export default { call };
