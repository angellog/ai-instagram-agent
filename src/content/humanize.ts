import { readFileSync } from "node:fs";
import type { Persona } from "../persona/schema.js";

/**
 * Human-sounding text (v1.0.32). The lexicon is ig-human's slop.json
 * (config/lexicon, MIT, see NOTICE.md): stock AI words and phrases with plain
 * replacements, invisible characters, typographic tells (the em dash) and
 * structural tells ("it's not just X, it's Y").
 *
 * Two uses:
 *  - cleanText: deterministic, on everything that goes out (captions, story
 *    text, reel hooks, replies, drafted comments): invisible characters gone,
 *    typography made plain. Emoji sequences are kept intact.
 *  - slopHits: words, phrases and structures, returned as feedback so the model
 *    rewrites in its own voice. Never a blind find-and-replace in a caption.
 * A word the influencer genuinely uses (their club, their niche) is exempt.
 */

interface Lexicon {
  invisible: Array<{ cp: string; name: string; action: "delete" | "space" }>;
  typographic: Array<{ from: string; name: string; to: string }>;
  words: Array<{ find: string; replace: string; family: string }>;
  phrases: Array<{ find: string; replace: string; family: string }>;
  structures: Array<{ id: string; regex: string; name: string; fix: string }>;
}

let lexicon: Lexicon | undefined;
function lex(): Lexicon {
  lexicon ??= JSON.parse(readFileSync("config/lexicon/slop.json", "utf8")) as Lexicon;
  return lexicon;
}

/** Words in the lexicon that are ordinary in our influencers' worlds. */
const ALWAYS_OK = new Set(["hack", "landscape", "arsenal", "vital"]);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let compiled:
  | {
      deletes: RegExp;
      spaces: RegExp;
      typo: Array<[RegExp, string]>;
      terms: Array<{ re: RegExp; find: string; replace: string }>;
      structures: Array<{ re: RegExp; name: string; fix: string }>;
    }
  | undefined;

function build() {
  if (compiled) return compiled;
  const L = lex();
  const cls = (action: "delete" | "space") =>
    L.invisible
      .filter((x) => x.action === action && x.cp !== "U+200D") // the joiner is handled separately: it holds emoji together
      .map((x) => x.cp.split("-").map((u) => `\\u{${u.replace(/^U\+/, "")}}`).join("-"))
      .join("");
  const terms = [...L.phrases, ...L.words]
    .sort((a, b) => b.find.length - a.find.length)
    .map((t) => ({ re: new RegExp(`(^|[^\\p{L}\\p{N}])(${esc(t.find)})(?=$|[^\\p{L}\\p{N}])`, "iu"), find: t.find, replace: t.replace }));
  const structures: Array<{ re: RegExp; name: string; fix: string }> = [];
  for (const s of L.structures) {
    try {
      const flags = s.regex.startsWith("(?i)") ? "iu" : "u";
      structures.push({ re: new RegExp(s.regex.replace(/^\(\?i\)/, ""), flags), name: s.name, fix: s.fix });
    } catch {
      // A pattern JS can't read is skipped rather than guessed at.
    }
  }
  compiled = {
    deletes: new RegExp(`[${cls("delete")}]`, "gu"),
    spaces: new RegExp(`[${cls("space")}]`, "gu"),
    typo: L.typographic.map((t) => [new RegExp(esc(t.from), "g"), t.to] as [RegExp, string]),
    terms,
    structures,
  };
  return compiled;
}

const EMOJI = /\p{Extended_Pictographic}/u;

/** Invisible characters out, plain typography in; emoji and line breaks untouched. */
export function cleanText(text: string): string {
  const c = build();
  let out = text.replace(c.deletes, "").replace(c.spaces, " ");
  // A zero-width joiner survives only between two emoji (it builds 👨‍👩‍👧 and ❤️‍🔥).
  out = [...out].filter((ch, i, all) => ch !== "‍" || (EMOJI.test(all[i - 1] ?? "") || all[i - 1] === "️") && EMOJI.test(all[i + 1] ?? "")).join("");
  for (const [re, to] of c.typo) out = out.replace(re, to);
  return out
    .replace(/ ,/g, ",")
    .replace(/,\s*,/g, ",")
    .replace(/,([.!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +\n/g, "\n")
    .trim();
}

/** Words this influencer uses for real (their club, niche, places, phrases): never flagged for them. */
export function personaWords(p: Persona): Set<string> {
  const text = [
    p.identity.occupation,
    p.identity.bio,
    ...p.interests,
    ...p.content_style,
    ...p.communication_style.signature_phrases,
    p.engagement.football?.team ?? "",
    ...(p.engagement.football?.rivals ?? []),
    ...p.visual.locations.map((l) => l.description),
  ]
    .join(" ")
    .toLowerCase();
  return new Set(text.match(/[\p{L}-]+/gu) ?? []);
}

export interface SlopHit {
  kind: "word" | "structure";
  found: string;
  /** A plain replacement (words) or how to fix it (structures). */
  hint: string;
}

/** Stock AI words, phrases and structures in a text, for feedback. */
export function slopHits(text: string, p?: Persona): SlopHit[] {
  const c = build();
  const own = p ? personaWords(p) : new Set<string>();
  const out: SlopHit[] = [];
  let rest = text.replace(/(^|\s)#[\p{L}\p{N}_]+/gu, " "); // hashtags are tags, not prose
  for (const t of c.terms) {
    const m = t.re.exec(rest);
    if (!m) continue;
    const word = t.find.toLowerCase();
    if (ALWAYS_OK.has(word) || (!word.includes(" ") && own.has(word))) continue;
    out.push({ kind: "word", found: m[2], hint: t.replace });
    rest = rest.replace(t.re, "$1 "); // "delve into" shouldn't also count as "delve"
  }
  for (const s of c.structures) if (s.re.test(text)) out.push({ kind: "structure", found: s.name, hint: s.fix });
  return out;
}

/** One line of feedback per hit. */
export function slopFeedback(hits: SlopHit[]): string[] {
  return hits.map((h) => (h.kind === "word" ? `stock word "${h.found}" (say "${h.hint}" or something of your own)` : `stock structure ${h.found}: ${h.hint}`));
}

/** The most common stock words, to name in prompts (cheap prevention). */
export function avoidList(n = 40): string[] {
  return lex()
    .words.map((w) => w.find)
    .filter((w) => !ALWAYS_OK.has(w))
    .slice(0, n);
}
