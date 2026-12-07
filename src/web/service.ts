// The service API (/api/service/v1): KickShot Studio's FeetBit Command Center talks to the
// influencer platform here, machine to machine (v1.0.33).
//
//   Authorization: Bearer <token>; this deployment holds only its SHA-256 (AGENT_SERVICE_TOKEN_SHA256),
//   so an env dump or a database backup never leaks a working credential. Without it the API answers 503.
//   It never reads the console's session cookie, and the console never accepts this token.
//
//   GET  /api/service/v1/influencers                 who can receive content, and whether their Instagram works
//   POST /api/service/v1/library                     hand a pair's slides to an influencer (idempotent on externalRef)
//   GET  /api/service/v1/library?prefix=kickshot:    every handed-off item with its post's live state
//   POST /api/service/v1/library/cancel              withdraw an item that hasn't gone out yet
//   GET  /api/service/v1/conversations?since=&limit= recent DM / comment threads across influencers (the shared inbox)
//   GET  /api/service/v1/insights                    followers + 30-day engagement per influencer
//
// What KickShot hands over goes through the influencer's normal library path: the caption is written in their
// own voice from the notes (unless KickShot sends a verbatim caption), the safety check and the review gate run,
// and the duplicate-proof publisher posts it at its time. The influencer stays a creator, not a reposting bot.
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getControls } from "../config/controls.js";
import { withInfluencer } from "../context.js";
import { many, one } from "../db/pool.js";
import { primaryAccount } from "../instagram/accounts.js";
import { saveLibraryItem, type LibraryItem, type Upload } from "../library/library.js";
import { errorMessage, PermanentError } from "../lib/errors.js";
import { recordEvent } from "../lib/events.js";
import { download } from "../storage/host.js";

export const SERVICE_PREFIX = "/api/service/v1";
const SHA256_HEX = /^[a-f0-9]{64}$/;
export const EXTERNAL_REF = /^[A-Za-z0-9._:@+=~-]{1,160}$/;
/** Where KickShot's slides live (its R2 bucket, FeetBit's media domain). Override with AGENT_SERVICE_MEDIA_HOSTS. */
export const DEFAULT_MEDIA_HOSTS = "*.r2.dev,media.feetbitsneakers.com,feetbitsneakers.com";

export function serviceTokenHash(): Buffer | null {
  const h = String(process.env.AGENT_SERVICE_TOKEN_SHA256 ?? "").trim().toLowerCase();
  return SHA256_HEX.test(h) ? Buffer.from(h, "hex") : null;
}

/** Constant-time: a near miss takes as long as a far one. */
export function serviceTokenMatches(token: string, expected: Buffer): boolean {
  const actual = createHash("sha256").update(token, "utf8").digest();
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** https only, and only from the allowed hosts ("*.r2.dev" matches any subdomain). */
export function allowedMediaUrl(raw: string, hosts = process.env.AGENT_SERVICE_MEDIA_HOSTS || DEFAULT_MEDIA_HOSTS): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  return hosts
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .some((h) => (h.startsWith("*.") ? host.endsWith(h.slice(1)) && host.length > h.length - 1 : host === h));
}

function fail(reply: FastifyReply, status: number, error: string, code?: string, extra: Record<string, unknown> = {}) {
  return reply.code(status).header("cache-control", "no-store").send({ error, ...(code ? { code } : {}), ...extra });
}

function bodyOf(req: FastifyRequest): unknown {
  const b = req.body as unknown;
  if (Buffer.isBuffer(b)) {
    const text = b.toString("utf8");
    return text ? JSON.parse(text) : {};
  }
  return b ?? {};
}

const handOffSchema = z.object({
  externalRef: z.string().regex(EXTERNAL_REF, "1–160 characters of [A-Za-z0-9._:@+=~-]"),
  /** The influencer: their Instagram username (with or without @) or their slug. */
  influencer: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(120),
  /** The only facts the caption may state: pair, sizes, price, how to order. */
  notes: z.string().max(1500).default(""),
  imageUrls: z.array(z.string().url()).min(1).max(10),
  /** ISO time. Missing or past: two minutes from now. */
  scheduledFor: z.string().datetime({ offset: true }).optional(),
  /** A verbatim caption (FeetBit's master caption). Missing: written in the influencer's voice from the notes. */
  caption: z.string().max(2200).optional(),
  /** Meta's AI label. KickShot's real product photos: false. Its AI renders: true. */
  aiGenerated: z.boolean().default(false),
});
export type HandOff = z.infer<typeof handOffSchema>;

interface InfluencerRow {
  id: number;
  slug: string;
  name: string;
  status: string;
  username: string | null;
  ig_user_id: string | null;
  token_expires_at: Date | null;
  disconnected_at: Date | null;
  last_error: string | null;
}

async function influencerRows(): Promise<InfluencerRow[]> {
  return many<InfluencerRow>(
    `SELECT i.id::int AS id, i.slug, i.name, i.status, a.username, a.ig_user_id::text AS ig_user_id, a.token_expires_at,
            CASE WHEN a.token_status = 'invalid' THEN coalesce(a.token_invalid_at, now()) END AS disconnected_at, a.token_error AS last_error
       FROM influencers i LEFT JOIN ig_accounts a ON a.influencer_id = i.id AND a.is_primary
      WHERE i.status IN ('active', 'paused', 'hatching')
      ORDER BY i.id`,
  ).catch(async () =>
    // Older schemas without the token-health columns.
    many<InfluencerRow>(
      `SELECT i.id::int AS id, i.slug, i.name, i.status, a.username, a.ig_user_id::text AS ig_user_id, a.token_expires_at,
              NULL::timestamptz AS disconnected_at, NULL::text AS last_error
         FROM influencers i LEFT JOIN ig_accounts a ON a.influencer_id = i.id AND a.is_primary
        WHERE i.status IN ('active', 'paused', 'hatching') ORDER BY i.id`,
    ),
  );
}

export async function findInfluencer(who: string): Promise<InfluencerRow | undefined> {
  const k = who.trim().replace(/^@/, "").toLowerCase();
  return (await influencerRows()).find((r) => r.slug.toLowerCase() === k || (r.username ?? "").toLowerCase() === k);
}

interface ItemView {
  externalRef: string;
  influencer: string;
  username: string | null;
  title: string;
  status: LibraryItem["status"];
  scheduledFor: string | null;
  post: { id: string; status: string; caption: string; permalink: string | null; publishedAt: string | null; error: string | null } | null;
  error: string | null;
  createdAt: string;
}

async function itemViews(where: string, params: unknown[]): Promise<ItemView[]> {
  const rows = await many<{
    external_ref: string; slug: string; username: string | null; title: string; status: LibraryItem["status"]; scheduled_for: Date | null;
    last_error: string | null; created_at: Date; post_id: string | null; post_status: string | null; caption: string | null;
    permalink: string | null; published_at: Date | null; post_error: string | null;
  }>(
    `SELECT li.external_ref, i.slug, a.username, li.title, li.status, li.scheduled_for, li.last_error, li.created_at,
            p.id::text AS post_id, p.status AS post_status, p.caption, p.permalink, p.published_at, p.last_error AS post_error
       FROM library_items li
       JOIN influencers i ON i.id = li.influencer_id
       LEFT JOIN ig_accounts a ON a.influencer_id = li.influencer_id AND a.is_primary
       LEFT JOIN posts p ON p.id = li.post_id
      WHERE li.external_ref IS NOT NULL AND ${where}
      ORDER BY li.created_at DESC
      LIMIT 500`,
    params,
  );
  return rows.map((r) => ({
    externalRef: r.external_ref,
    influencer: r.slug,
    username: r.username,
    title: r.title,
    status: r.status,
    scheduledFor: r.scheduled_for?.toISOString() ?? null,
    post: r.post_id
      ? { id: r.post_id, status: r.post_status!, caption: r.caption ?? "", permalink: r.permalink, publishedAt: r.published_at?.toISOString() ?? null, error: r.post_error }
      : null,
    error: r.last_error,
    createdAt: r.created_at.toISOString(),
  }));
}

/** The item for (influencer, ref), if it exists. */
async function existing(influencerId: number, ref: string): Promise<ItemView | undefined> {
  return (await itemViews("li.influencer_id = $1 AND li.external_ref = $2", [influencerId, ref]))[0];
}

/** Hand a set of slides to an influencer's library. Idempotent: the same ref returns the same item. */
export async function handOff(input: HandOff): Promise<{ item: ItemView; created: boolean }> {
  const inf = await findInfluencer(input.influencer);
  if (!inf) throw Object.assign(new PermanentError(`no influencer called ${input.influencer}`), { status: 422, code: "UNKNOWN_INFLUENCER" });
  const found = await existing(inf.id, input.externalRef);
  if (found) return { item: found, created: false };
  if (!inf.username) throw Object.assign(new PermanentError(`${inf.slug} has no Instagram account connected`), { status: 422, code: "NOT_CONNECTED" });
  const bad = input.imageUrls.filter((u) => !allowedMediaUrl(u));
  if (bad.length) throw Object.assign(new PermanentError(`image URLs must be https on an allowed host (${bad[0]})`), { status: 422, code: "MEDIA_HOST" });

  const when = input.scheduledFor ? new Date(input.scheduledFor) : undefined;
  const scheduledFor = !when || when.getTime() < Date.now() + 60_000 ? new Date(Date.now() + 2 * 60_000) : when;

  return withInfluencer(inf.id, async () => {
    const files: Upload[] = [];
    for (const [i, url] of input.imageUrls.entries()) {
      const bytes = await download(url, 25 * 1024 * 1024).catch((e) => {
        throw Object.assign(new PermanentError(`could not fetch slide ${i + 1}: ${errorMessage(e)}`), { status: 422, code: "MEDIA_FETCH" });
      });
      files.push({ bytes, mime: "image/jpeg", filename: `slide-${String(i + 1).padStart(2, "0")}.jpg` });
    }
    try {
      await saveLibraryItem({
        title: input.title,
        notes: input.notes,
        files,
        mode: "scheduled",
        scheduledFor,
        target: "feed",
        by: "service:kickshot",
        externalRef: input.externalRef,
        source: "kickshot",
        plan: { caption: input.caption?.trim() || undefined, aiGenerated: input.aiGenerated },
      });
    } catch (e) {
      // Two calls raced: the unique index let one through; return that one.
      if ((e as { code?: string }).code === "23505") {
        const again = await existing(inf.id, input.externalRef);
        if (again) return { item: again, created: false };
      }
      throw e;
    }
    await recordEvent("info", "service", `KickShot handed over: ${input.title}`, { ref: input.externalRef, at: scheduledFor.toISOString() });
    return { item: (await existing(inf.id, input.externalRef))!, created: true };
  });
}

/** Withdraw an item whose post hasn't started going out. */
export async function cancelHandOff(influencer: string, ref: string): Promise<ItemView> {
  const inf = await findInfluencer(influencer);
  if (!inf) throw Object.assign(new PermanentError(`no influencer called ${influencer}`), { status: 422, code: "UNKNOWN_INFLUENCER" });
  const item = await existing(inf.id, ref);
  if (!item) throw Object.assign(new PermanentError("no such item"), { status: 404, code: "NOT_FOUND" });
  if (item.post && ["publishing", "published"].includes(item.post.status)) {
    throw Object.assign(new PermanentError(`it is already ${item.post.status}`), { status: 409, code: "ALREADY_OUT" });
  }
  if (item.post) await one("UPDATE posts SET status = 'rejected', last_error = 'withdrawn by KickShot', updated_at = now() WHERE id = $1 AND status NOT IN ('publishing', 'published')", [item.post.id]);
  await one("UPDATE library_items SET status = 'archived', updated_at = now() WHERE influencer_id = $1 AND external_ref = $2", [inf.id, ref]);
  return (await existing(inf.id, ref))!;
}

export interface ThreadView {
  influencer: string;
  account: string | null;
  threadKey: string;
  channel: "dm" | "comments";
  contact: { igsid: string; username: string | null; trust: string };
  mediaId: string | null;
  summary: string | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  messageCount: number;
  last: { direction: "in" | "out"; text: string; at: string; status: string } | null;
}

export async function conversations(since: Date, limit: number): Promise<ThreadView[]> {
  const rows = await many<{
    slug: string; account: string | null; thread_key: string; channel: "dm" | "comments"; ig_scoped_id: string; username: string | null; trust: string;
    media_id: string | null; summary: string | null; last_inbound_at: Date | null; last_outbound_at: Date | null; message_count: number;
    m_direction: "in" | "out" | null; m_text: string | null; m_at: Date | null; m_status: string | null;
  }>(
    `SELECT i.slug, a.username AS account, c.thread_key, c.channel, u.ig_scoped_id, u.username, u.trust, c.media_id, c.summary,
            c.last_inbound_at, c.last_outbound_at, c.message_count, m.direction AS m_direction, m.text AS m_text, m.created_at AS m_at, m.status AS m_status
       FROM conversations c
       JOIN influencers i ON i.id = c.influencer_id
       JOIN ig_users u ON u.id = c.ig_user_id
       LEFT JOIN ig_accounts a ON a.influencer_id = c.influencer_id AND a.is_primary
       LEFT JOIN LATERAL (SELECT direction, text, created_at, status FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) m ON true
      WHERE c.updated_at >= $1 AND i.status <> 'archived'
      ORDER BY greatest(coalesce(c.last_inbound_at, c.updated_at), coalesce(c.last_outbound_at, c.updated_at)) DESC
      LIMIT $2`,
    [since, limit],
  );
  return rows.map((r) => ({
    influencer: r.slug,
    account: r.account,
    threadKey: r.thread_key,
    channel: r.channel,
    contact: { igsid: r.ig_scoped_id, username: r.username, trust: r.trust },
    mediaId: r.media_id,
    summary: r.summary,
    lastInboundAt: r.last_inbound_at?.toISOString() ?? null,
    lastOutboundAt: r.last_outbound_at?.toISOString() ?? null,
    messageCount: r.message_count,
    last: r.m_direction ? { direction: r.m_direction, text: r.m_text ?? "", at: r.m_at!.toISOString(), status: r.m_status ?? "" } : null,
  }));
}

export async function insights(): Promise<unknown[]> {
  const out = [];
  for (const inf of await influencerRows()) {
    const [now, weekAgo, posts, totals, top] = await Promise.all([
      one<{ followers: number | null; day: string }>("SELECT followers, day::text FROM account_metrics WHERE influencer_id = $1 AND followers IS NOT NULL ORDER BY day DESC LIMIT 1", [inf.id]).catch(() => undefined),
      one<{ followers: number | null }>("SELECT followers FROM account_metrics WHERE influencer_id = $1 AND followers IS NOT NULL AND day <= current_date - 7 ORDER BY day DESC LIMIT 1", [inf.id]).catch(() => undefined),
      one<{ week: number; month: number }>(
        "SELECT count(*) FILTER (WHERE published_at >= now() - interval '7 days')::int AS week, count(*) FILTER (WHERE published_at >= now() - interval '30 days')::int AS month FROM posts WHERE influencer_id = $1 AND status = 'published'",
        [inf.id],
      ),
      // The latest checkpoint per post, summed over the last 30 days.
      one<{ reach: number; likes: number; comments: number; saves: number; shares: number }>(
        `SELECT coalesce(sum(reach), 0)::int AS reach, coalesce(sum(likes), 0)::int AS likes, coalesce(sum(comments), 0)::int AS comments,
                coalesce(sum(saves), 0)::int AS saves, coalesce(sum(shares), 0)::int AS shares
           FROM (SELECT DISTINCT ON (e.post_id) e.* FROM engagement_metrics e JOIN posts p ON p.id = e.post_id
                  WHERE p.influencer_id = $1 AND p.published_at >= now() - interval '30 days' ORDER BY e.post_id, e.collected_at DESC) x`,
        [inf.id],
      ),
      one<{ permalink: string | null; likes: number | null; reach: number | null; score: number | null }>(
        `SELECT p.permalink, e.likes, e.reach, e.score FROM engagement_metrics e JOIN posts p ON p.id = e.post_id
          WHERE p.influencer_id = $1 AND p.published_at >= now() - interval '30 days' ORDER BY e.score DESC NULLS LAST LIMIT 1`,
        [inf.id],
      ),
    ]);
    const dms = await one<{ inbound: number; outbound: number }>(
      "SELECT count(*) FILTER (WHERE direction = 'in')::int AS inbound, count(*) FILTER (WHERE direction = 'out' AND status = 'sent')::int AS outbound FROM messages WHERE influencer_id = $1 AND created_at >= now() - interval '7 days'",
      [inf.id],
    );
    out.push({
      influencer: inf.slug,
      username: inf.username,
      followers: now?.followers ?? null,
      followersDelta7d: now?.followers != null && weekAgo?.followers != null ? now.followers - weekAgo.followers : null,
      measuredOn: now?.day ?? null,
      posts7d: posts?.week ?? 0,
      posts30d: posts?.month ?? 0,
      engagement30d: totals ?? { reach: 0, likes: 0, comments: 0, saves: 0, shares: 0 },
      topPost30d: top ?? null,
      messages7d: dms ?? { inbound: 0, outbound: 0 },
    });
  }
  return out;
}

export function registerService(app: FastifyInstance): void {
  // Every service route: the bearer token, checked against its hash.
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith(SERVICE_PREFIX)) return;
    const expected = serviceTokenHash();
    if (!expected) return fail(reply, 503, "service API not configured (AGENT_SERVICE_TOKEN_SHA256)", "NOT_CONFIGURED");
    const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token || !serviceTokenMatches(token, expected)) return fail(reply, 401, "unauthorized", "UNAUTHORIZED");
  });

  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const out = await fn(req, reply);
      if (!reply.sent) reply.header("cache-control", "no-store");
      return out;
    } catch (e) {
      if (e instanceof SyntaxError) return fail(reply, 400, "body is not valid JSON", "INVALID_JSON");
      if (e instanceof z.ZodError) return fail(reply, 400, "invalid input", "INVALID_INPUT", { issues: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
      const status = (e as { status?: number }).status;
      if (status) return fail(reply, status, errorMessage(e), (e as { code?: string }).code);
      if (e instanceof PermanentError) return fail(reply, 422, errorMessage(e), "REJECTED");
      req.log.error({ err: e }, "service API error");
      return fail(reply, 500, "internal error", "INTERNAL");
    }
  };

  app.get(`${SERVICE_PREFIX}/influencers`, guard(async () => {
    const list = [];
    for (const r of await influencerRows()) {
      const c = await withInfluencer(r.id, async () => getControls()).catch(() => undefined);
      const acct = r.username ? await withInfluencer(r.id, async () => primaryAccount()).catch(() => undefined) : undefined;
      list.push({
        id: r.id,
        slug: r.slug,
        name: r.name,
        status: r.status,
        username: r.username,
        igUserId: r.ig_user_id,
        connected: Boolean(acct) && !r.disconnected_at,
        tokenExpiresAt: r.token_expires_at?.toISOString() ?? null,
        mode: c?.mode ?? null,
        paused: c?.paused ?? null,
        problem: r.disconnected_at ? r.last_error ?? "disconnected" : null,
      });
    }
    return { influencers: list };
  }));

  app.post(`${SERVICE_PREFIX}/library`, guard(async (req, reply) => {
    const input = handOffSchema.parse(bodyOf(req));
    const { item, created } = await handOff(input);
    return reply.code(created ? 201 : 200).send({ item, created });
  }));

  app.get(`${SERVICE_PREFIX}/library`, guard(async (req) => {
    const prefix = String((req.query as Record<string, string>).prefix ?? "").slice(0, 120);
    const items = prefix ? await itemViews("li.external_ref LIKE $1", [`${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`]) : await itemViews("li.source = 'kickshot'", []);
    return { items };
  }));

  app.post(`${SERVICE_PREFIX}/library/cancel`, guard(async (req) => {
    const b = z.object({ influencer: z.string().min(1).max(60), externalRef: z.string().regex(EXTERNAL_REF) }).parse(bodyOf(req));
    return { item: await cancelHandOff(b.influencer, b.externalRef) };
  }));

  app.get(`${SERVICE_PREFIX}/conversations`, guard(async (req) => {
    const q = req.query as Record<string, string>;
    const since = q.since && !Number.isNaN(Date.parse(q.since)) ? new Date(q.since) : new Date(Date.now() - 14 * 86400_000);
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 200));
    return { threads: await conversations(since, limit) };
  }));

  app.get(`${SERVICE_PREFIX}/insights`, guard(async () => ({ influencers: await insights(), at: new Date().toISOString() })));

}
