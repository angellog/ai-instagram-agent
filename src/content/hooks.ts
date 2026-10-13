import { readFileSync } from "node:fs";
import { rng } from "./activities.js";

/**
 * Hooks (v1.0.32). The formulas and the scorer are ported from ig-reel
 * (hooks.json + hookscore.py, config/lexicon, MIT, see NOTICE.md).
 *
 * The scorer is five text heuristics (length, something concrete, something at
 * stake, the payload up front, a viewer to aim at) plus dealbreakers. Its
 * author measured it: good at catching weak hooks (greetings, preambles,
 * nothing concrete), useless at ranking two decent ones. So we use it only as
 * a floor: a WEAK hook gets one rewrite, nothing more.
 *
 * Our influencers are openly AI, so formulas that run on personal proof
 * ("$18,000 is what one clause cost me", "I posted daily for 60 days") are
 * left out: their numbers would be invented. A number in a hook has to be true
 * inside the influencer's own storyline or the business facts.
 */

interface Formula {
  id: number;
  name: string;
  template: string;
  example: string;
  on_screen: string;
  best_for: string;
  trap: string;
  match?: string;
}

/** Formulas an AI persona can use honestly (no invented costs, results, stats or before/after). */
export const PERSONA_SAFE = [2, 3, 7, 10, 11, 12, 16, 18, 19, 20, 21, 22, 24, 26];

type HookData = { hooks: Formula[]; classify_order: number[]; rules: string[] };
let data: HookData | undefined;
const load = (): HookData => (data ??= JSON.parse(readFileSync("config/lexicon/hooks.json", "utf8")) as HookData);

export function formulas(safeOnly = true): Formula[] {
  const all = load().hooks;
  return safeOnly ? all.filter((f) => PERSONA_SAFE.includes(f.id)) : all;
}

let matchers: Array<{ id: number; name: string; re: RegExp }> | undefined;
/** Which formula a hook follows, if any (first match in the source's classification order). */
export function classifyHook(hook: string): { id: number; name: string } | undefined {
  if (!matchers) {
    const byId = new Map(load().hooks.map((h) => [h.id, h]));
    matchers = [];
    for (const id of load().classify_order) {
      const h = byId.get(id);
      if (!h?.match) continue;
      try {
        matchers.push({ id, name: h.name, re: new RegExp(h.match.replace(/^\(\?i\)/, ""), "iu") });
      } catch {
        // a pattern JS can't read is skipped
      }
    }
  }
  const m = matchers.find((x) => x.re.test(hook));
  return m ? { id: m.id, name: m.name } : undefined;
}

/** A few safe formulas for today (same set all day), for the planner prompt. */
export function hookBlock(seed: string, n = 6): string {
  const rand = rng(seed);
  const pick = formulas()
    .map((f) => ({ f, r: rand() }))
    .sort((a, b) => a.r - b.r)
    .slice(0, n)
    .map((x) => x.f);
  return `HOOK FORMULAS (pick one that fits, make it yours; never copy the example):
${pick.map((f) => `- ${f.name}: "${f.template}" e.g. "${f.example}". Trap: ${f.trap}`).join("\n")}
Hook rules: open on the payoff, no greeting or "in this video", 5-12 words, one concrete thing (a place, a person, a number that is TRUE in your life or the business facts; never an invented cost, result or statistic), something at stake, aimed at the viewer. No emoji or hashtags in the hook.`;
}

// ------------------------------------------------------------------ scoring (port of hookscore.py)

const WORD_RE = /[A-Za-z0-9$%'’-]+/g;
const NUMBER_RE = /\$\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:%|k\b|x\b|hrs?\b|hours?\b|mins?\b|minutes?\b|days?\b|weeks?\b|months?\b|years?\b)?/gi;
const PROPER_RE = /(?<!^)\b[A-Z][a-z]{2,}\b/g;
const HASHTAG_RE = /(?:^|\s)#\w+/;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}☀-➿]/u;
const SPOKEN = new Set("zero two three four five six seven eight nine ten eleven twelve fifteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion dozen half twice triple".split(" "));
const MONEY = new Set("dollars dollar bucks grand percent cents millionaire billionaire revenue profit salary rent shillings ugx".split(" "));
const STAKES = new Set(
  "stop never wrong mistake mistakes lost lose losing cost costs broke broken failed failure fail nobody no not don't dont doesn't didn't can't won't quit quitting fired deleted delete killed kills kill replaced replaces cut beat free paid charged hired saved first banned illegal worst hate hated wasted waste scam lie lied lying truth secret hidden stole stolen before until instead but except unless problem risk danger warning regret wish should shouldn't still already only without versus vs actually".split(
    " ",
  ),
);
const WEAK_OPENERS = ["so", "ok", "okay", "hey", "hi", "hello", "guys", "yo", "alright", "welcome", "today", "basically", "honestly", "look", "listen", "um", "just", "let", "lets", "let's", "i wanted", "i want", "one of", "have you", "did you", "do you", "are you", "in this", "in today", "the thing", "a lot", "there is", "there are", "this is", "it is", "as a", "when it", "if you've", "you know"];
const IMPERATIVES = new Set("stop steal copy delete try watch read save use build make write send take start quit never always don't dont do put run check".split(" "));
const DEALBREAKERS: Array<[RegExp, string]> = [
  [/^\s*(?:stop scrolling|don'?t scroll)/i, 'opens with "stop scrolling"'],
  [/\b(?:in (?:this|today'?s) (?:video|reel)|i'?m going to show you|i'?ll show you how)\b/i, "video preamble: open on the payoff"],
  [/^\s*(?:hey |hi |what'?s up |welcome )/i, "a greeting"],
  [HASHTAG_RE, "a hashtag in the hook"],
  [EMOJI_RE, "an emoji in the hook"],
];

const clamp = (n: number) => Math.max(0, Math.min(100, n));
const wordsOf = (t: string) => t.replace(/(?<=\d),(?=\d)/g, "").match(WORD_RE) ?? [];
const low = (t: string) => wordsOf(t).map((w) => w.toLowerCase().replace(/^['’]+|['’]+$/g, ""));
const numbersIn = (t: string) => (t.match(NUMBER_RE) ?? []).map((n) => n.trim()).filter(Boolean);
const startsNumber = (w: string) => new RegExp(`^(?:${NUMBER_RE.source})`, "i").test(w) && /\d/.test(w);

export type HookCheck = "length" | "specificity" | "stakes" | "frontload" | "address";
export interface HookScore {
  score: number;
  verdict: "STRONG" | "OK" | "WEAK";
  checks: Record<HookCheck, { score: number; detail: string }>;
  weakest: HookCheck;
  flags: string[];
}

export function scoreHook(text: string): HookScore {
  const w = wordsOf(text);
  const l = low(text);
  // length
  const n = w.length;
  let len = n >= 5 && n <= 12 ? 100 : n < 5 ? clamp(100 - (5 - n) * 20) : clamp(100 - (n - 12) * 11);
  if (text.trim().length > 60) len -= 12;
  // specificity
  const propers = new Set(text.match(PROPER_RE) ?? []);
  const spoken = l.filter((x) => SPOKEN.has(x) || MONEY.has(x));
  const hits = numbersIn(text).length + propers.size + spoken.length;
  const spec = hits === 0 ? 15 : clamp(45 + hits * 30);
  // stakes
  const markers = new Set(l.filter((x) => STAKES.has(x)));
  if (/\$\s?\d/.test(text)) markers.add("a price");
  const stakes = markers.size === 0 ? 20 : markers.size === 1 ? 70 : 100;
  // frontload
  let front = 0;
  let frontDetail = "empty";
  if (w.length) {
    const opener = l.slice(0, 2).join(" ");
    const weak = WEAK_OPENERS.find((x) => opener.startsWith(x) || l[0] === x);
    const payload = l.findIndex((t, i) => STAKES.has(t) || SPOKEN.has(t) || MONEY.has(t) || startsNumber(w[i]) || (i > 0 && /^[A-Z][a-z]{2,}$/.test(w[i])));
    const base = payload < 0 ? 30 : payload <= 3 ? 100 : payload <= 6 ? 70 : 40;
    front = clamp(base - (weak ? 30 : 0));
    frontDetail = `${payload < 0 ? "no payload word" : `payload at word ${payload + 1}`}${weak ? `; weak opener "${weak}"` : ""}`;
  }
  // address
  const lower = text.toLowerCase();
  const address = /\b(you|your|you're|youre|yourself)\b/.test(lower) ? 100 : l[0] && IMPERATIVES.has(l[0]) ? 90 : /\b(i|my|me|we|our)\b/.test(lower) ? 70 : 35;

  const checks: HookScore["checks"] = {
    length: { score: len, detail: `${n} words (want 5-12)` },
    specificity: { score: spec, detail: hits ? `${hits} concrete marker(s)` : "nothing concrete: no number, name or place" },
    stakes: { score: stakes, detail: markers.size ? `${markers.size} tension marker(s)` : "nothing at stake" },
    frontload: { score: front, detail: frontDetail },
    address: { score: address, detail: address === 100 ? "speaks to the viewer" : address === 90 ? "imperative opener" : address === 70 ? "first person" : "nobody in the room" },
  };
  const flags = DEALBREAKERS.filter(([re]) => re.test(text)).map(([, m]) => m);
  const scores = Object.values(checks).map((c) => c.score);
  const score = Math.round(clamp((scores.reduce((a, b) => a + b, 0) / scores.length) * 0.6 + Math.min(...scores) * 0.4 - flags.length * 15) * 10) / 10;
  const weakest = (Object.keys(checks) as HookCheck[]).reduce((a, b) => (checks[b].score < checks[a].score ? b : a));
  const verdict = score >= 70 && Math.min(...scores) >= 55 && !flags.length ? "STRONG" : score >= 50 ? "OK" : "WEAK";
  return { score, verdict, checks, weakest, flags };
}

/** Feedback for one rewrite of a weak hook. */
export function hookFeedback(hook: string, s: HookScore): string {
  return `The hook "${hook}" scored ${s.score} (${s.verdict}): weakest is ${s.weakest} (${s.checks[s.weakest].detail})${s.flags.length ? `; ${s.flags.join("; ")}` : ""}. Rewrite the hook to fix that, keeping everything true.`;
}
