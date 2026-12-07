import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { withInfluencer } from "../../src/context.js";
import { publishPost } from "../../src/content/publish.js";
import { many, one } from "../../src/db/pool.js";
import { setInstagramClient } from "../../src/instagram/accounts.js";
import { setStorageFetch } from "../../src/storage/host.js";
import { buildServer } from "../../src/web/server.js";
import { allowedMediaUrl } from "../../src/web/service.js";
import { resetState, teardown } from "../helpers/db.js";
import { FakeInstagram } from "../helpers/fakeInstagram.js";

const TOKEN = "kickshot-service-token-for-tests";
let app: FastifyInstance;
let fake: FakeInstagram;
let photo: Buffer;
let fetched: string[];

const auth = { authorization: `Bearer ${TOKEN}` };
const json = (method: "GET" | "POST", url: string, body?: unknown, headers: Record<string, string> = auth) =>
  app.inject({ method, url, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { payload: JSON.stringify(body) } : {}) });

const handOff = (o: Record<string, unknown> = {}) => ({
  externalRef: "kickshot:2026-12-07-air-jordan-4-black-cat:zuri.test",
  influencer: "@zuri.test",
  title: "Air Jordan 4 Black Cat",
  notes: "Sizes 42, 43. 180,000 UGX. Order: DM @feetbitgroup.",
  imageUrls: ["https://pub-abc.r2.dev/k/1.jpg", "https://pub-abc.r2.dev/k/2.jpg"],
  scheduledFor: new Date(Date.now() + 3 * 3600_000).toISOString(),
  ...o,
});

beforeEach(async () => {
  process.env.AGENT_SERVICE_TOKEN_SHA256 = createHash("sha256").update(TOKEN).digest("hex");
  await resetState({ mode: "autonomous", posting_window_start_hour: 0, posting_window_end_hour: 24 });
  fake = new FakeInstagram();
  setInstagramClient(fake.client());
  photo ??= await sharp({ create: { width: 1080, height: 1350, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer();
  fetched = [];
  setStorageFetch(async (url) => {
    fetched.push(String(url));
    return new Response(new Uint8Array(photo), { headers: { "content-type": "image/jpeg" } });
  });
  app ??= await buildServer();
});
afterAll(async () => {
  delete process.env.AGENT_SERVICE_TOKEN_SHA256;
  setStorageFetch(fetch);
  await app?.close();
  await teardown();
});

describe("service API auth", () => {
  it("is off without a configured hash, refuses a wrong token, and never accepts the console's admin auth", async () => {
    delete process.env.AGENT_SERVICE_TOKEN_SHA256;
    expect((await json("GET", "/api/service/v1/influencers")).statusCode).toBe(503);
    process.env.AGENT_SERVICE_TOKEN_SHA256 = createHash("sha256").update(TOKEN).digest("hex");
    expect((await json("GET", "/api/service/v1/influencers", undefined, { authorization: "Bearer nope" })).statusCode).toBe(401);
    expect((await json("GET", "/api/service/v1/influencers", undefined, {})).statusCode).toBe(401);
    expect((await json("GET", "/api/service/v1/influencers")).statusCode).toBe(200);
  });

  it("only takes media from https on the allowed hosts", () => {
    expect(allowedMediaUrl("https://pub-dc10626b.r2.dev/a.jpg")).toBe(true);
    expect(allowedMediaUrl("https://media.feetbitsneakers.com/store/a.jpg")).toBe(true);
    expect(allowedMediaUrl("http://pub-x.r2.dev/a.jpg")).toBe(false);
    expect(allowedMediaUrl("https://r2.dev.evil.com/a.jpg")).toBe(false);
    expect(allowedMediaUrl("https://169.254.169.254/latest")).toBe(false);
    expect(allowedMediaUrl("https://user:pw@pub-x.r2.dev/a.jpg")).toBe(false);
    expect(allowedMediaUrl("not a url")).toBe(false);
  });
});

describe("influencers", () => {
  it("lists every influencer with its account and controls", async () => {
    const r = await json("GET", "/api/service/v1/influencers");
    expect(r.json()).toMatchObject({ influencers: [{ id: 1, username: "zuri.test", connected: true, mode: "autonomous", paused: false }] });
  });
});

describe("handing a pair to an influencer", () => {
  it("creates a scheduled library post once, and a retry returns the same item", async () => {
    const r1 = await json("POST", "/api/service/v1/library", handOff());
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ created: true, item: { externalRef: handOff().externalRef, username: "zuri.test", title: "Air Jordan 4 Black Cat" } });
    expect(fetched.slice(0, 2)).toEqual(handOff().imageUrls); // (then the hosted copy, read back for the caption)
    const r2 = await json("POST", "/api/service/v1/library", handOff());
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toMatchObject({ created: false });
    expect(await many("SELECT 1 FROM library_items")).toHaveLength(1);
    const post = await one<{ media_type: string; origin: string; ai_generated: boolean | null; scheduled_for: Date }>("SELECT media_type, origin, ai_generated, scheduled_for FROM posts");
    expect(post).toMatchObject({ media_type: "CAROUSEL", origin: "library", ai_generated: false });
    expect(Math.abs(post!.scheduled_for.getTime() - Date.parse(handOff().scheduledFor as string))).toBeLessThan(1000);
  });

  it("keeps a verbatim caption when KickShot sends one", async () => {
    const caption = "💬 DM @feetbitgroup\nAir Jordan 4 Black Cat\nSIZES: 42 43\nPRICE: 180K";
    await json("POST", "/api/service/v1/library", handOff({ caption }));
    expect((await one<{ caption: string }>("SELECT caption FROM posts"))!.caption.startsWith(caption)).toBe(true);
  });

  it("publishes a real-photo carousel without Meta's AI label", async () => {
    await json("POST", "/api/service/v1/library", handOff({ scheduledFor: undefined }));
    const p = (await one<{ id: string; status: string }>("SELECT id, status FROM posts"))!;
    if (p.status !== "approved") await one("UPDATE posts SET status = 'approved' WHERE id = $1", [p.id]);
    await withInfluencer(1, () => publishPost(p.id));
    const carousel = fake.callsTo("POST", /\/media$/).find((c) => (c.body as Record<string, unknown>).media_type === "CAROUSEL");
    expect(carousel).toBeDefined();
    expect((carousel!.body as Record<string, unknown>).is_ai_generated).toBeUndefined();
    const view = (await json("GET", "/api/service/v1/library?prefix=kickshot:")).json();
    expect(view.items[0]).toMatchObject({ post: { status: "published", permalink: expect.any(String) } });
  });

  it("rejects unknown influencers, bad refs, foreign media hosts and bad JSON with clear codes", async () => {
    expect((await json("POST", "/api/service/v1/library", handOff({ influencer: "nobody" }))).json()).toMatchObject({ code: "UNKNOWN_INFLUENCER" });
    expect((await json("POST", "/api/service/v1/library", handOff({ externalRef: "has spaces" }))).json()).toMatchObject({ code: "INVALID_INPUT" });
    const foreign = await json("POST", "/api/service/v1/library", handOff({ imageUrls: ["https://example.com/x.jpg"] }));
    expect([foreign.statusCode, foreign.json().code]).toEqual([422, "MEDIA_HOST"]);
    expect(fetched).toEqual([]);
    const bad = await app.inject({ method: "POST", url: "/api/service/v1/library", headers: { ...auth, "content-type": "application/json" }, payload: "{nope" });
    expect([bad.statusCode, bad.json().code]).toEqual([400, "INVALID_JSON"]);
  });

  it("withdraws an item that hasn't gone out, and refuses one that has", async () => {
    await json("POST", "/api/service/v1/library", handOff());
    const c = await json("POST", "/api/service/v1/library/cancel", { influencer: "zuri.test", externalRef: handOff().externalRef });
    expect(c.json()).toMatchObject({ item: { status: "archived", post: { status: "rejected" } } });
    await json("POST", "/api/service/v1/library", handOff({ externalRef: "kickshot:other:zuri.test" }));
    await one("UPDATE posts SET status = 'published', ig_media_id = 'm1' WHERE library_item_id = (SELECT id FROM library_items WHERE external_ref = 'kickshot:other:zuri.test')");
    expect((await json("POST", "/api/service/v1/library/cancel", { influencer: "zuri.test", externalRef: "kickshot:other:zuri.test" })).statusCode).toBe(409);
  });
});

describe("inbox and insights", () => {
  it("lists recent threads with their last message", async () => {
    const u = await one<{ id: number }>("INSERT INTO ig_users (influencer_id, ig_scoped_id, username) VALUES (1, 'igsid-1', 'buyer1') RETURNING id");
    const c = await one<{ id: number }>(
      "INSERT INTO conversations (influencer_id, ig_user_id, channel, thread_key, last_inbound_at, message_count) VALUES (1, $1, 'dm', 'dm:igsid-1', now(), 1) RETURNING id",
      [u!.id],
    );
    await one("INSERT INTO messages (influencer_id, conversation_id, direction, channel, text, status) VALUES (1, $1, 'in', 'dm', 'Do you have size 43?', 'received')", [c!.id]);
    const r = (await json("GET", "/api/service/v1/conversations")).json();
    expect(r.threads).toEqual([expect.objectContaining({ influencer: "zuri", account: "zuri.test", channel: "dm", contact: expect.objectContaining({ username: "buyer1" }), last: expect.objectContaining({ direction: "in", text: "Do you have size 43?" }) })]);
  });

  it("reports followers and engagement per influencer", async () => {
    await one("INSERT INTO account_metrics (influencer_id, day, followers) VALUES (1, current_date - 8, 100), (1, current_date, 130)");
    const r = (await json("GET", "/api/service/v1/insights")).json();
    expect(r.influencers[0]).toMatchObject({ username: "zuri.test", followers: 130, followersDelta7d: 30, posts7d: 0, engagement30d: { reach: 0 } });
  });
});
