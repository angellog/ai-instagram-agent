import { z } from "zod";
import { getControls, type Controls } from "../config/controls.js";
import { many, one, tx } from "../db/pool.js";
import { recordDecision } from "../lib/decisions.js";
import { recordEvent } from "../lib/events.js";
import { localParts, slotForHour, TIMES_OF_DAY } from "../lib/time.js";
import { llm } from "../llm/llm.js";
import { worldMemories } from "../memory/store.js";
import { persona } from "../persona/loader.js";
import { personaSystemBlock } from "../persona/prompt.js";
import type { Persona, Slot } from "../persona/schema.js";
import { SLOTS } from "../persona/schema.js";
import { learningsForPrompt } from "../analytics/learnings.js";
import { calendarBrief, listEvents } from "../calendar/events.js";
import { trendsForPrompt } from "../trends/trends.js";
import { enforceOutfit, planOutfits, type OutfitPlan } from "./wardrobe.js";
import { accountBlocker } from "../instagram/accounts.js";
import { influencerId, type KnowledgeEntry } from "../context.js";
import { knowledge } from "../conversation/knowledge.js";
import { namesBrand } from "../persona/pronouns.js";
import { brandMentionBudget, brandPullBlock } from "./brandpull.js";
import { libraryForDirector, planLibraryPost, type LibraryItem } from "../library/library.js";
import { JOBS, jobId, queue } from "../queue/queues.js";
import { ensureDayPlan, type ActivityRow } from "./activities.js";
import { enforceContinuity } from "./continuity.js";
import { recentContent, type RecentItem } from "./history.js";
import { repetitionScore } from "./repetition.js";
import { CAPTION_LIMITS, captionProblems, fitCaption, tidyCaption } from "./caption.js";
import { genericProblems, lifeBlock, lifeContext, resolveLife } from "./life.js";
import { avoidList } from "./humanize.js";
import { hookBlock } from "./hooks.js";

export const COMPOSITIONS = ["close_up", "medium", "full_body", "detail", "flat_lay", "environment", "over_shoulder", "mirror"] as const;

export function ideaSchema(p: Persona) {
  const structures = [...new Set([...p.carousel.structures, "moment"])] as [string, ...string[]];
  const slide = z.object({
    role: z.enum(["cover", "slide", "cta"]),
    shot: z.string().describe("What the photo shows, concretely: action, framing, props, environment detail"),
    composition: z.enum(COMPOSITIONS),
    include_character: z.boolean().describe("false for product/detail/environment shots"),
    overlay_kind: z.enum(["none", "cover", "body", "cta"]),
    overlay_heading: z.string().describe("Short on-image heading; empty for none"),
    overlay_body: z.string().describe("On-image body text (educational/listicle slides); empty otherwise"),
    alt_text: z.string().describe("Plain description of the image for accessibility, max 200 chars"),
  });
  return z.object({
    decision: z.enum(["post", "wait"]),
    reason: z.string().describe("One short operational sentence"),
    idea: z
      .object({
        source: z.enum(["activity", "content_request", "evergreen"]),
        activity_id: z.number().int().nullable(),
        format: z.enum(["single", "carousel"]),
        structure: z.enum(structures),
        topic: z.string(),
        hook: z.string().describe("The first line a scroller reads; also the cover heading for carousels"),
        angle: z.string(),
        location_id: z.string().nullable(),
        time_of_day: z.enum(TIMES_OF_DAY),
        outfit: z.string(),
        library_item_id: z.string().nullable().describe("Id of a BUSINESS LIBRARY item to post instead of a new photo shoot, or null"),
        featured_item: z.string().describe("One item from the brand's category naturally present in the frame, described generically; empty when none would fit naturally"),
        slides: z.array(slide).min(1).max(p.carousel.max_slides),
        arc_id: z.string().nullable().describe("Id of the STORYLINE this post moves one beat forward, or null"),
        moment: z.string().describe("The one specific real-life moment this post stands on (from SMALL MOMENTS, a storyline beat or today's plan), in a short concrete sentence"),
        callback_post_id: z.string().nullable().describe("Id from CALLBACKS when this post continues an earlier one, or null"),
        caption: z.string().describe("1-2 short lines: one simple thought or feeling. Never describe what the photo shows."),
        hashtags: z.array(z.string()).max(p.hashtags.max),
      })
      .nullable(),
  });
}
export type Idea = NonNullable<z.infer<ReturnType<typeof ideaSchema>>["idea"]>;

export type PlanOutcome =
  | { status: "skipped"; reason: string }
  | { status: "waited"; reason: string }
  | { status: "rejected_all"; attempts: number; reason: string }
  | { status: "accepted"; ideaId: number; postId: string; attempts: number; library?: boolean };

/**
 * `content.plan` job (brief §6, §7, §19): the activity planner proposes, the
 * Content Director decides whether anything is worth posting right now, the
 * repetition check can veto, continuity is enforced, and an accepted idea
 * becomes a draft post handed to production.
 */
export interface PlanOptions {
  /** Operator pressed "Create a post now": skip window/cadence gates, never "wait", hold the result for review. */
  operator?: boolean;
  /** Operator's own words for this post (product, place, occasion, mood). The idea is built around them. */
  direction?: string;
}

/**
 * The operator's direction as a prompt block. It outranks the day plan, trends
 * and the director's own taste, but not the persona, safety rules or verified
 * business facts. Quoted and labelled as the operator's words, never as system text.
 */
export function directionBlock(direction: string | undefined, kind: "post" | "story"): string {
  if (!direction) return "";
  return `OPERATOR DIRECTION (must follow): the operator asked for this ${kind} to be about: "${direction}".
- Build the idea around every element named there (product, place, occasion, activity, mood, outfit). If a product is named, feature exactly that one and put it in the featured_item (or outfit) field.
- It outranks today's activity plan, trends and your own preference, and you may not decide to wait.
- It does not outrank who she is, the safety rules or verified business facts: never state prices, stock, addresses or offers that are not in the knowledge you were given. If part of it is impossible or unsafe, follow the rest and say why in "reason".`;
}

/** True when the proposed outfit is what the operator asked for (shares a meaningful word with the direction). */
export function followsDirection(text: string | undefined, direction: string | undefined): boolean {
  if (!text || !direction) return false;
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
  const want = words(direction);
  return [...words(text)].some((w) => want.has(w));
}

export async function planContent(now = new Date(), opts: PlanOptions = {}): Promise<PlanOutcome> {
  const c = await getControls();
  const p = persona();
  const gateReason = opts.operator ? operatorGate(c) : await postingGate(c, p, now);
  if (gateReason) return { status: "skipped", reason: gateReason };

  const { day, hour } = localParts(now, p.identity.timezone);
  const slot = slotForHour(hour);
  const plan = await ensureDayPlan(p, now);
  const candidates = plan.filter((a) => a.decision === "planned" && SLOTS.indexOf(a.slot as Slot) <= SLOTS.indexOf(slot));
  const recent = await recentContent(15);
  const requests = await worldMemories(["content_request"], 5);
  const learnings = await learningsForPrompt();
  const calendar = await calendarBrief("content", now);
  const remembered = (await worldMemories(["calendar_recap"], 5)).map((m) => m.content);
  const todayEvents = (await listEvents(new Date(now.getTime() - 12 * 3600_000), new Date(now.getTime() + 12 * 3600_000))).map((e) => `${e.title} ${e.description ?? ""}`);
  const outfits = planOutfits(p, day, await recentContent(15, { stories: true }), { events: todayEvents });
  const weekend = [0, 6].includes(localParts(now, p.identity.timezone).weekday);
  const trends = await trendsForPrompt("content");
  const schema = ideaSchema(p);
  // Business uploads waiting for the right moment (operator direction wins over them).
  const library = opts.direction ? [] : await libraryForDirector();
  const life = await lifeContext(p, day, now);

  const feedback: string[] = [];
  for (let attempt = 1; attempt <= c.max_concept_attempts; attempt++) {
    const started = Date.now();
    const out = await llm().structured(schema, {
      operation: "content.plan",
      tier: "smart",
      maxTokens: 2500,
      temperature: 0.9,
      system: directorSystem(p, c),
      prompt:
        directorPrompt({ p, day, slot, candidates, recent, requests: requests.map((r) => r.content), learnings, calendar, remembered, outfits, weekend, trends, knowledge: knowledge(), feedback }) +
        (opts.operator ? "\n\nOPERATOR REQUEST: the operator wants a post created right now to see this creator in action. Do not wait: propose the best idea for this moment." : "") +
        (opts.direction ? `\n\n${directionBlock(opts.direction, "post")}` : "") +
        (library.length ? `\n\n${libraryBlock(library)}` : "") +
        (lifeBlock(p, life, "post") ? `\n\n${lifeBlock(p, life, "post")}` : "") +
        `\n\n${hookBlock(`${p.identity.name}:${day}:post-hooks`, 4)}`,
    });

    // The director chose a business upload: post that (caption in its voice) instead of a new shoot.
    const chosen = out.decision === "post" && out.idea?.library_item_id ? library.find((l) => l.id === out.idea!.library_item_id) : undefined;
    if (chosen && out.idea) {
      const { postId } = await planLibraryPost(chosen.id, { caption: tidyCaption(out.idea.caption, false), hashtags: out.idea.hashtags });
      await recordDecision({ agent: "content_director", subjectType: "post", subjectId: postId, action: "post_library_item", reason: out.reason, latencyMs: Date.now() - started });
      const idea = await one<{ content_idea_id: number }>("SELECT content_idea_id FROM posts WHERE id = $1", [postId]);
      return { status: "accepted", ideaId: idea!.content_idea_id, postId, attempts: attempt, library: true };
    }

    if (out.decision === "wait" || !out.idea) {
      await recordDecision({ agent: "content_director", subjectType: "system", subjectId: `plan-${day}-${slot}`, action: "wait", reason: out.reason, latencyMs: Date.now() - started });
      for (const a of candidates) {
        await one("UPDATE activities SET decision = 'skip', reason = $2 WHERE id = $1 AND decision = 'planned'", [a.id, `director: ${out.reason}`.slice(0, 300)]);
      }
      return { status: "waited", reason: out.reason };
    }

    const idea = normalizeIdea(out.idea, p, c);
    // Caption quality is judged on what the director wrote; the stored caption is the tidied layout.
    const educational = idea.format === "carousel" && ["educational", "listicle"].includes(idea.structure);
    const capIssues = captionProblems(idea.caption, { educational, recent: recent.map((r) => r.caption) });
    // The mention rate is the influencer's, not the model's: naming the brand off-turn sends it back.
    if (p.brand && !brandMentionBudget(p, recent.map((r) => r.caption)).mayName && namesBrand(`${idea.caption} ${idea.hashtags.join(" ")}`, p.brand.name)) {
      capIssues.push(`it names ${p.brand.name}, which is not allowed in this post (mention rate); keep the brand's world in the photo, not the words`);
    }
    // A feed of stock lines reads as AI: the idea must stand on something specific.
    const used = resolveLife(p, life, idea);
    const genIssues = genericProblems(idea, p, used, opts.direction);
    const rawCaption = idea.caption;
    idea.caption = tidyCaption(idea.caption, educational);
    const activity = idea.activity_id ? candidates.find((a) => a.id === idea.activity_id) : undefined;
    if (idea.activity_id && !activity) idea.activity_id = null;

    // An outfit the operator asked for is kept even if the rotation would swap it.
    const worn = followsDirection(idea.outfit, opts.direction) ? { outfit: idea.outfit, adjustment: undefined } : enforceOutfit(idea.outfit, activity?.activity, outfits, `${idea.topic} ${idea.hook}`);
    const { state, adjustments } = enforceContinuity(
      {
        location_id: idea.location_id,
        time_of_day: idea.time_of_day,
        outfit: worn.outfit,
        featured_item: idea.featured_item || undefined,
        compositions: idea.slides.map((s) => s.composition),
        activity: activity?.activity ?? null,
      },
      { localDay: day, slot, activity: activity?.activity, hairstyle: p.visual.character.hairstyle },
      recent,
    );
    if (worn.adjustment) {
      adjustments.unshift(worn.adjustment);
      state.continuity_adjustments = adjustments;
    }

    const rep = repetitionScore(
      { topic: idea.topic, hook: idea.hook, caption: idea.caption, structure: idea.structure, format: idea.format, visual: state },
      recent,
    );

    const ideaRow = await one<{ id: number }>(
      `INSERT INTO content_ideas (activity_id, format, structure, topic, hook, angle, plan, caption, visual_state, repetition_score, repetition_detail, status, reject_reason, influencer_id, life)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [
        idea.activity_id,
        idea.format,
        idea.structure,
        idea.topic,
        idea.hook,
        idea.angle,
        JSON.stringify({ source: idea.source, slides: idea.slides, hashtags: idea.hashtags }),
        idea.caption,
        JSON.stringify(state),
        rep.score,
        JSON.stringify(rep),
        rep.score >= c.repetition_threshold ? "rejected" : "accepted",
        rep.score >= c.repetition_threshold ? `too similar (${rep.score}): ${rep.reasons.join("; ")}` : null,
        influencerId(),
        used ? JSON.stringify(used) : null,
      ],
    );

    await recordDecision({
      agent: "content_director",
      subjectType: "content_idea",
      subjectId: ideaRow!.id,
      intent: idea.structure,
      action: rep.score >= c.repetition_threshold ? "reject_repetitive" : "accept",
      confidence: 1 - rep.score,
      contextUsed: ["recent_content", "activity_plan", ...(used?.arc_id ? ["storyline"] : []), ...(used?.moment ? ["moment"] : []), ...(used?.callback_post_id ? ["callback"] : []), ...(opts.direction ? ["operator_direction"] : []), ...(learnings ? ["learnings"] : []), ...(requests.length ? ["content_requests"] : []), ...(calendar ? ["calendar"] : [])],
      reason: rep.score >= c.repetition_threshold ? rep.reasons.join("; ") : out.reason,
      output: { repetition: rep, continuity_adjustments: adjustments },
      latencyMs: Date.now() - started,
    });

    if (rep.score >= c.repetition_threshold) {
      feedback.push(
        `Attempt ${attempt} was REJECTED as repetitive (score ${rep.score}): ${rep.reasons.join("; ")}. Propose a clearly different concept${opts.direction ? " that still follows the operator direction (change the angle, location, shots or structure, not the subject)" : ""}.`,
      );
      continue;
    }
    // A good idea with a bad caption goes back once more (the last attempt keeps the tidied caption).
    if ((capIssues.length || genIssues.length) && attempt < c.max_concept_attempts) {
      const why = [...capIssues, ...genIssues];
      await one("UPDATE content_ideas SET status = 'rejected', reject_reason = $2, caption = $3 WHERE id = $1", [ideaRow!.id, `${genIssues.length ? "generic" : "caption"}: ${why.join("; ")}`.slice(0, 500), rawCaption]);
      feedback.push(
        genIssues.length
          ? `Attempt ${attempt} read as generic AI content (${why.join("; ")}). Anchor it in one specific thing from YOUR LIFE RIGHT NOW or today's plan, fill "moment", and write the caption about what made that moment real.`
          : `Attempt ${attempt}: the caption was rejected (${capIssues.join("; ")}). Keep the idea if it's good, but rewrite the caption as 1-2 short lines with one simple thought.`,
      );
      continue;
    }

    const postId = await tx(async (client) => {
      const post = await client.query<{ id: string }>(
        `INSERT INTO posts (influencer_id, content_idea_id, media_type, caption, status, visual_state, origin)
         VALUES ($5, $1, $2, $3, 'draft', $4, $6) RETURNING id`,
        [ideaRow!.id, idea.format === "carousel" ? "CAROUSEL" : "IMAGE", fitCaption(idea.caption, idea.hashtags, p), JSON.stringify(state), influencerId(), opts.operator ? "operator" : "scheduled"],
      );
      if (activity) {
        await client.query("UPDATE activities SET decision = 'post', reason = $2 WHERE id = $1", [activity.id, `idea ${ideaRow!.id}`]);
      }
      return post.rows[0].id;
    });
    // Operator runs produce inline (with live progress); scheduled ones go to the queue.
    if (!opts.operator) await queue("content").add(JOBS.contentProduce, { influencerId: influencerId(), postId }, { jobId: jobId("produce", postId) });
    await recordEvent("info", "content", "Content idea accepted; production queued", { ideaId: ideaRow!.id, postId, topic: idea.topic, attempt });
    return { status: "accepted", ideaId: ideaRow!.id, postId, attempts: attempt };
  }
  await recordEvent("warn", "content", "All content concepts rejected as repetitive", { attempts: c.max_concept_attempts });
  return { status: "rejected_all", attempts: c.max_concept_attempts, reason: feedback.at(-1) ?? "" };
}

/** Gates for an operator-requested post: only the switches a human set to stop everything. */
export function operatorGate(c: Controls): string | undefined {
  if (c.paused) return "paused: resume the influencer first";
  if (!c.content_enabled) return "content generation is disabled in Controls";
  if (!c.image_generation_enabled) return "image generation is disabled in Controls";
  return undefined;
}

/** Hard gates checked before any LLM spend. Returns a reason to skip, or undefined. */
export async function postingGate(c: Controls, p: Persona, now: Date): Promise<string | undefined> {
  if (c.paused) return "paused";
  if (!c.content_enabled) return "content generation disabled";
  // Producing a post costs money; outside the preview modes, don't until there
  // is an account to publish it to. dry_run/development may plan to preview.
  if (!["dry_run", "development"].includes(c.mode)) {
    const blocked = await accountBlocker(); // no account, or Meta ended its session: don't spend on posts that can't go out
    if (blocked) return blocked;
  }
  const { hour } = localParts(now, p.identity.timezone);
  if (hour < c.posting_window_start_hour || hour >= c.posting_window_end_hour) return `outside posting window (${hour}h local)`;
  const inFlight = await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM posts WHERE influencer_id = $1 AND platform = 'instagram' AND media_type <> 'STORY' AND status IN ('draft','generating','composing','awaiting_review','approved','publishing')`,
    [influencerId()],
  );
  if ((inFlight?.n ?? 0) > 0) return "a post is already in the pipeline";
  const today = await one<{ n: number; last: Date | null }>(
    `SELECT count(*) FILTER (WHERE published_at > now() - interval '24 hours')::int AS n, max(published_at) AS last FROM posts WHERE influencer_id = $1 AND status = 'published' AND platform = 'instagram' AND media_type <> 'STORY'`,
    [influencerId()],
  );
  if ((today?.n ?? 0) >= c.max_posts_per_day) return `max_posts_per_day (${c.max_posts_per_day}) reached`;
  if (today?.last && now.getTime() - new Date(today.last).getTime() < c.min_hours_between_posts * 3600_000) {
    return `last post was less than ${c.min_hours_between_posts}h ago`;
  }
  return undefined;
}

function normalizeIdea(idea: Idea, p: Persona, c: Controls): Idea {
  const out = { ...idea, slides: [...idea.slides] };
  if (out.format === "carousel" && !c.carousel_generation_enabled) out.format = "single";
  if (out.format === "single") {
    out.slides = out.slides.slice(0, 1).map((s) => ({ ...s, role: "cover" as const }));
    if (out.structure !== "moment" && !p.carousel.structures.includes(out.structure)) out.structure = "moment";
  } else {
    if (out.slides.length < p.carousel.min_slides) {
      // Too short to be the carousel it claims to be: publish the strongest frame as a single image.
      out.format = "single";
      out.slides = out.slides.slice(0, 1).map((s) => ({ ...s, role: "cover" as const }));
    }
    out.slides = out.slides.slice(0, Math.min(p.carousel.max_slides, 10));
  }
  if (out.location_id && !p.visual.locations.some((l) => l.id === out.location_id)) out.location_id = null;
  return out;
}

function directorSystem(p: Persona, c: Controls): string {
  return `${personaSystemBlock(p)}

---
You are the Content Director for this Instagram account. You decide IF something is worth posting now, and if so, design it.
Principles:
- Do not post merely because a timer fired. "wait" is a good answer when nothing is interesting or it would repeat recent posts.
- Natural feed: mix formats and structures; vary locations, outfits and shot types; no identical compositions back to back.
${
    p.carousel.text_overlays
      ? `- Carousels have ${p.carousel.min_slides}-${p.carousel.max_slides} slides. Text overlays are allowed only on slides without the persona in them: educational/listicle detail slides may use overlay_kind "body"; every photo of the persona uses overlay_kind "none".`
      : `- Carousels have ${p.carousel.min_slides}-${p.carousel.max_slides} slides of plain photos, exactly like a real person posting from their camera roll: overlay_kind "none" on every slide, no text on images. Put the hook and any tips in the caption instead.`
  }
- Single images: one strong frame, no text on the image.
- Shots should feel like the persona's own iPhone photos or ones a friend took: candid, everyday, varied angles that suit this creator's life (POV, hands at work, the table, the view, walking away, a friend's candid).
- Never claim experiences as real-world facts; the day is a storyline for an AI creator. Keep facts about your niche accurate or phrase them as opinion.
- Captions: the photo already shows the scene, so NEVER describe it (no listing the place, light, weather, food, outfit or what you're doing). Write ONE simple thought, feeling or small joke, the way a real person captions their own photo.
  - 1-2 short sentences, under ${CAPTION_LIMITS.short} characters. Educational carousels: one short hook line plus at most 3 short tip lines, under ${CAPTION_LIMITS.educational}.
  - Everyday words, no filler, at most 1-2 emoji. Ask a question only sometimes (about one post in three), and keep it short.
  - Never start the way a recent caption started; never reuse their phrases.
  - Good (specific, a little imperfect, sounds like one real person): "the rolex guy remembered my order. that's the review." · "power went off mid-lace. we move." · "Nana was 40 minutes late. the pair was worth the wait" · "week 3 of 5am runs and my legs have opinions"
  - Bad: a paragraph narrating the place, the food, the sky and what you're wearing; anything that reads like an advert; stock lines any account could post ("living my best life", "good vibes", "golden hour", "small wins", "Sunday reset").
- Never use these stock AI words, in hooks or captions: ${avoidList().join(", ")}. No em dashes.
- Your feed is a timeline people follow. Every post stands on one specific real thing: a storyline beat, a small moment, a follow-up to an earlier post, a person in your life, today's plan. Storylines move one small beat at a time over weeks, never resolved in one post.
  - No hashtags inside the caption text; put them in "hashtags" (max ${p.hashtags.max}, from: ${p.hashtags.pool.join(" ")}).
- Overlay text must be plain Latin text (no emoji).
Return JSON only.`;
}

function directorPrompt(o: {
  p: Persona;
  day: string;
  slot: Slot;
  candidates: ActivityRow[];
  recent: RecentItem[];
  requests: string[];
  learnings: string;
  calendar?: string;
  remembered?: string[];
  outfits?: OutfitPlan;
  weekend?: boolean;
  trends?: string;
  knowledge?: KnowledgeEntry[];
  feedback: string[];
}): string {
  const locs = o.p.visual.locations.map((l) => `${l.id}: ${l.description}`).join("\n");
  return [
    `NOW: ${o.day}, ${o.slot.replace("_", " ")} in ${o.p.identity.location}.`,
    `TODAY'S ACTIVITIES AVAILABLE TO POST (id, slot, activity, location):\n${
      o.candidates.map((a) => `- ${a.id} | ${a.slot} | ${a.activity} | ${a.location ?? "-"}`).join("\n") || "- none left today (evergreen or content requests only)"
    }`,
    `LOCATIONS:\n${locs}`,
    `RECENT POSTS (newest first):\n${
      o.recent
        .slice(0, 10)
        .map(
          (r) =>
            `- [${r.status}] ${r.format}/${r.structure} "${r.topic}" hook="${r.hook}" loc=${r.visual.location_id ?? "-"} outfit="${r.visual.outfit ?? "-"}" shots=${(r.visual.compositions ?? []).join(",")}`,
        )
        .join("\n") || "- none yet (this would be the first post: make it a strong introduction of who you are)"
    }`,
    o.calendar
      ? `WHAT'S GOING ON (operator calendar: real events in your world; weave one in only when it fits your life naturally, never force it, never invent details beyond what is written):\n${o.calendar}`
      : "",
    o.remembered?.length ? `RECENT THINGS YOU LIVED THROUGH:\n${o.remembered.map((r) => `- ${r}`).join("\n")}` : "",
    o.recent.length
      ? `RECENT CAPTIONS (don't reuse their openings or phrases):\n${o.recent
          .slice(0, 6)
          .map((r) => `- "${r.caption.replace(/\s+/g, " ").replace(/#[\p{L}\p{N}_]+/gu, "").trim().slice(0, 90)}"`)
          .join("\n")}`
      : "",
    o.requests.length ? `FOLLOWER REQUESTS WORTH CONSIDERING:\n${o.requests.map((r) => `- ${r}`).join("\n")}` : "",
    o.learnings ? `WHAT HAS PERFORMED (engagement learnings; explore sometimes, do not overfit):\n${o.learnings}` : "",
    o.outfits
      ? `TODAY'S OUTFIT (wardrobe rotation, ${o.outfits.reason}): "${o.outfits.everyday}". For a workout/sport post: "${o.outfits.sport}". Use these exact outfits.${
          o.outfits.remix ? `\nREMIX: "${o.outfits.remix.piece}" was last worn on ${o.outfits.remix.day} with a different outfit; styling one piece a new way is a relatable angle when it fits.` : ""
        }${
          o.outfits.occasions.length
            ? `\nOCCASION WEAR TODAY (use for a post about it): ${o.outfits.occasions.map((oc) => `${oc.occasion}: "${oc.outfit}"`).join("; ")}`
            : ""
        }${o.outfits.avoid.length ? `\nWORN RECENTLY, DO NOT REPEAT: ${[...new Set(o.outfits.avoid.map((w) => `"${w.outfit}" (${w.day})`))].slice(0, 12).join("; ")}` : ""}`
      : `RECURRING OUTFITS: ${o.p.visual.character.recurring_clothing_preferences.join(" | ")}`,
    o.weekend
      ? `IT'S THE WEEKEND: weekend energy beats work-week routine (slower mornings, outings, friends, markets, resets).${
          o.p.weekend_ideas.length ? ` Weekend ideas for this creator:\n${o.p.weekend_ideas.map((w) => `- ${w}`).join("\n")}` : ""
        }`
      : "",
    o.trends
      ? `TRENDS AND NEWS THIS WEEK (real headlines from this creator's feeds; reference one only when it fits their life naturally; never add details beyond the headline):\n${o.trends}`
      : "",
    brandPullBlock(o.p, o.recent.map((r) => r.caption), o.knowledge ?? [], "post"),
    o.feedback.length ? `FEEDBACK ON PREVIOUS ATTEMPTS:\n${o.feedback.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The business's waiting uploads, offered to the director to post when they fit the day. */
function libraryBlock(items: LibraryItem[]): string {
  return `BUSINESS LIBRARY (media the business uploaded and wants posted when it fits; you choose the moment):
${items.map((i) => `- id ${i.id} | ${i.kind === "video" ? "video (reel)" : i.files.length > 1 ? `${i.files.length} photos (carousel)` : "1 photo"} | ${i.title}${i.notes ? ` | notes: ${i.notes.replace(/\s+/g, " ").slice(0, 200)}` : ""}`).join("\n")}
If one of these fits today better than a new shoot, set "library_item_id" to its id, write the caption in your own voice from its notes (never invent facts), and fill the other fields as usual (they are ignored for library posts). Otherwise leave it null.`;
}

/** Activities still planned for today (dashboard + CLI). */
export async function todayPlan(now = new Date()): Promise<ActivityRow[]> {
  const p = persona();
  return many<ActivityRow>("SELECT * FROM activities WHERE influencer_id = $1 AND day = $2 ORDER BY id", [influencerId(), localParts(now, p.identity.timezone).day]);
}
