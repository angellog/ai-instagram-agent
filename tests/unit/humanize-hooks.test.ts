import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { outliers } from "../../src/analytics/learnings.js";
import { tidyCaption } from "../../src/content/caption.js";
import { classifyHook, formulas, hookBlock, PERSONA_SAFE, scoreHook } from "../../src/content/hooks.js";
import { avoidList, cleanText, slopHits } from "../../src/content/humanize.js";
import { genericProblems } from "../../src/content/life.js";
import { commentProblems } from "../../src/engagement/scout.js";
import { parsePersona } from "../../src/persona/parse.js";

const zuri = parsePersona(readFileSync("config/persona.yaml", "utf8"));

describe("clean text", () => {
  it("removes invisible characters and typographic tells, keeps emoji whole", () => {
    expect(cleanText("Fresh pair​ — honestly “clean”… done now")).toBe('Fresh pair, honestly "clean"... done now');
    expect(cleanText("family 👨‍👩‍👧 and ❤️‍🔥")).toBe("family 👨‍👩‍👧 and ❤️‍🔥");
    expect(cleanText("a‍b ﻿c \u{E0041}d")).toBe("ab c d"); // a joiner between letters is a watermark
    expect(cleanText("line one\nline two")).toBe("line one\nline two");
  });

  it("runs on every caption", () => {
    expect(tidyCaption("week 3 — legs have opinions", false)).toBe("week 3, legs have opinions");
  });
});

describe("stock AI words", () => {
  it("finds words, phrases and structures, but not hashtags or this influencer's own words", () => {
    const hits = slopHits("Let's delve into this seamless journey #elevate. Arsenal at the weekend", zuri).map((h) => h.found.toLowerCase());
    expect(hits).toEqual(["delve into", "seamless", "journey"]);
    expect(slopHits("not only fast but also clean", zuri)[0]).toMatchObject({ kind: "structure" });
    expect(slopHits("quick iPhone hack for battery")).toEqual([]);
    expect(avoidList(10)).toContain("leverage");
  });

  it("sends a stock-worded idea back, and drops a stock-worded comment", () => {
    const out = genericProblems({ topic: "Kololo run", hook: "Kololo at 5am", caption: "This run was transformative, a seamless start" }, zuri, { moment: "x".repeat(20) });
    expect(out.join(" ")).toMatch(/stock word "transformative".*stock word "seamless"/);
    expect(commentProblems("that colourway is stunning", zuri)).toBe("sounds AI-written (stunning)");
  });
});

describe("hooks", () => {
  it("scores exactly like the original hookscore.py", () => {
    // Values produced by hookscore.py --json on the same lines.
    expect(scoreHook("$18,000 is what one missing clause cost me.").score).toBe(81.4);
    expect(scoreHook("Hey guys, in this video I'll show you my sneakers")).toMatchObject({ score: 0, verdict: "WEAK" });
    expect(scoreHook("Stop cleaning white pairs with toothpaste. Use this instead.")).toMatchObject({ score: 85.8, verdict: "STRONG" });
    expect(scoreHook("afternoons like this")).toMatchObject({ score: 25.2, verdict: "WEAK", weakest: expect.any(String) });
    expect(scoreHook("Nobody tells you that Kololo at 5am is the best gym in Kampala.").score).toBe(81.6);
  });

  it("names the formula a hook follows", () => {
    expect(classifyHook("Stop cleaning white pairs with toothpaste. Use this instead.")?.name).toBe("Negative Command");
    expect(classifyHook("Nobody tells you that the airstrip is busiest at 5am")?.name).toBe("Nobody Tells You");
    expect(classifyHook("afternoons like this")).toBeUndefined();
  });

  it("offers only formulas an AI persona can use honestly", () => {
    const names = formulas().map((f) => f.name);
    expect(names).toHaveLength(PERSONA_SAFE.length);
    for (const banned of ["Cost Confession", "The Receipt", "The Flop Record", "The Statistic", "Insider Leak"]) expect(names).not.toContain(banned);
    const block = hookBlock("seed", 6);
    expect(block).not.toMatch(/Cost Confession|The Receipt/);
    expect(block).toMatch(/never an invented cost, result or statistic/);
    expect(hookBlock("seed", 6)).toBe(block); // same set all day
  });
});

describe("beating its own normal", () => {
  const day = (n: number) => new Date(Date.UTC(2026, 9, n));
  const post = (i: number, views: number, hook = "a hook") => ({ post_id: `p${i}`, format: "single", structure: "moment", topic: `t${i}`, hook, views, reach: null, published_at: day(i) });

  it("flags posts at 2x the median of the posts before them, once there are 5 to compare", () => {
    const rows = [post(1, 100), post(2, 120), post(3, 900), post(4, 90), post(5, 110), post(6, 100), post(7, 400, "Stop washing suede in the sink. Brush it dry instead."), post(8, 130)];
    const out = outliers(rows);
    expect(out.map((o) => o.post_id)).toEqual(["p7"]); // p3 is huge but has nothing to compare with yet
    expect(out[0]).toMatchObject({ multiple: 3.8, formula: "Negative Command" });
  });
});
