// The cat's inner life: mood, energy, bond and name, what moves them, and pet.json.
//
// mood -1..1 relaxes toward content (0.2) with a 30 minute half-life; energy 0..1 drains while
// awake and refills asleep; bond 0..1 grows with attention, at most 0.05 a calendar day. Nothing
// here punishes neglect: time away only rests the cat and brings it back toward content.
// Times are milliseconds since the epoch, passed in (no clock of its own).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONTENT = 0.2;
const HALF_LIFE_S = 30 * 60;
const REPEAT_MS = 10 * 60 * 1000; // a pet or treat within this of the last is worth half as much
const BOND_STEP = 0.01;
const BOND_PER_DAY = 0.05;
const DRAIN_ACTIVE = 0.25 / 3600; // energy per second
const DRAIN_IDLE = 0.1 / 3600;
const RECOVER = 1.0 / 3600;
const TREAT_ENERGY = 0.15;
const NAME_MAX = 20;

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

export function newInner(now) {
  return { v: 1, name: null, mood: CONTENT, energy: 1, bond: 0, lastSeen: now, born: now, counts: { pets: 0, treats: 0, plays: 0 }, recent: {} };
}

// The worth of a pet or treat: 1, or half the previous one's when that was within ten minutes.
function worth(recent, kind, now) {
  const at = recent[`${kind}At`];
  const prev = recent[`${kind}Worth`];
  return typeof at === "number" && now - at < REPEAT_MS && typeof prev === "number" ? prev / 2 : 1;
}

function addBond(s, now) {
  const day = new Date(now).toDateString();
  const today = s.recent.bondDay === day ? s.recent.bondToday ?? 0 : 0;
  const step = Math.min(BOND_STEP, BOND_PER_DAY - today);
  if (step <= 1e-12) return;
  s.bond = clamp(s.bond + step, 0, 1);
  s.recent.bondDay = day;
  s.recent.bondToday = today + step;
}

export function applyMoment(inner, moment, now) {
  if (!moment || typeof moment !== "object") return inner;
  const s = { ...inner, counts: { ...inner.counts }, recent: { ...inner.recent } };
  let delta = 0;
  if (moment.type === "interact") {
    if (moment.action === "pet") {
      const w = worth(s.recent, "pet", now);
      delta = 0.08 * w;
      s.recent.petAt = now;
      s.recent.petWorth = w;
      s.counts.pets++;
      addBond(s, now);
    } else if (moment.action === "treat") {
      const w = worth(s.recent, "treat", now);
      delta = 0.05 * w;
      s.recent.treatAt = now;
      s.recent.treatWorth = w;
      s.counts.treats++;
      s.energy = clamp(s.energy + TREAT_ENERGY, 0, 1);
    } else if (moment.action === "play") {
      delta = 0.06;
      s.counts.plays++;
      addBond(s, now);
    }
  } else if (moment.type === "turn") {
    if (moment.outcome === "ok") delta = 0.03;
    else if (moment.outcome === "error") delta = -0.08;
  } else if (moment.type === "tool" && moment.phase === "end" && moment.ok === false) delta = -0.04;
  s.mood = clamp(s.mood + delta, -1, 1);
  return s;
}

// Applies `seconds` of time: mood relaxes toward content, energy drains awake (faster when
// active) and refills asleep. Junk or negative gaps count as no time.
export function elapse(inner, seconds, { asleep = false, active = false } = {}) {
  const t = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const mood = CONTENT + (inner.mood - CONTENT) * Math.pow(0.5, t / HALF_LIFE_S);
  const rate = asleep ? RECOVER : active ? -DRAIN_ACTIVE : -DRAIN_IDLE;
  return { ...inner, mood: clamp(mood, -1, 1), energy: clamp(inner.energy + rate * t, 0, 1) };
}

export function petPath(env = process.env) {
  const base = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude");
  return path.join(base, "meowcode", "pet.json");
}

// Text from a file or another session, safe to show: control characters and escape sequences
// stripped, trimmed, cut to `max` characters with an ellipsis; null when nothing is left.
export function sanitizeText(raw, max) {
  const t = strip(raw);
  if (!t) return null;
  const chars = [...t];
  return chars.length <= max ? t : `${chars.slice(0, max - 1).join("")}…`;
}

// Strips control characters and escape sequences (so a name can never drive the terminal),
// trims, and returns null when nothing or more than 20 characters are left.
export function sanitizeName(raw) {
  const name = strip(raw);
  if (name === null) return null;
  const length = [...name].length;
  return length >= 1 && length <= NAME_MAX ? name : null;
}

function strip(raw) {
  if (typeof raw !== "string") return null;
  return raw
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)/g, "") // OSC, DCS and other strings
    .replace(/\x1b[\s\S]?/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const num = (v, lo, hi, fallback) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : fallback);
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

function fromFile(raw, now) {
  const fresh = newInner(now);
  const recent = {};
  if (raw.recent && typeof raw.recent === "object")
    for (const [k, v] of Object.entries(raw.recent))
      if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "string") recent[k] = v;
  const counts = raw.counts && typeof raw.counts === "object" ? raw.counts : {};
  return {
    v: 1,
    name: sanitizeName(raw.name),
    mood: num(raw.mood, -1, 1, fresh.mood),
    energy: num(raw.energy, 0, 1, fresh.energy),
    bond: num(raw.bond, 0, 1, fresh.bond),
    lastSeen: num(raw.lastSeen, 0, Infinity, now),
    born: num(raw.born, 0, Infinity, now),
    counts: { pets: count(counts.pets), treats: count(counts.treats), plays: count(counts.plays) },
    recent,
  };
}

// -> { inner, broken }. A file that can't be parsed is moved to pet.json.broken and the cat starts
// fresh; a missing file is a new cat.
export function loadPet(file, now) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { inner: newInner(now), broken: false };
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
    return { inner: fromFile(raw, now), broken: false };
  } catch {
    try {
      fs.renameSync(file, `${file}.broken`);
    } catch {}
    return { inner: newInner(now), broken: true };
  }
}

// Writes a temporary file and renames it into place, so a reader never sees half a cat.
export function savePet(file, inner) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(inner)}\n`);
  fs.renameSync(tmp, file);
}
