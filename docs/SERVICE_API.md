# Service API (`/api/service/v1`)

Machine-to-machine API for **KickShot Studio's FeetBit Command Center** (`~/Projects/kickshot`, `docs/COMMAND-CENTER.md`).
KickShot hands posted pairs to the influencers, and reads their inboxes and numbers into one dashboard.

Source: `src/web/service.ts` · tests: `tests/integration/service.test.ts` · since v1.0.33.

## Auth

```
Authorization: Bearer <token>
```

- This deployment stores only the token's SHA-256: `AGENT_SERVICE_TOKEN_SHA256` (64 hex). Unset → every route answers `503 NOT_CONFIGURED`.
- KickShot holds the token itself as `AGENT_SERVICE_TOKEN` in its `.env`, with `AGENT_URL` (this service's public URL).
- The service routes never read the console session cookie, and the console's `/api/*` routes never accept this token.
- Rotate: generate a new token, set its hash here (`railway variables --set AGENT_SERVICE_TOKEN_SHA256=…`), set the token in KickShot's `.env`, `kickshot service restart`.

```bash
TOKEN=$(openssl rand -hex 32); printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1
```

## Routes

| Route | What it does |
|---|---|
| `GET /influencers` | `{ influencers: [{ id, slug, name, status, username, igUserId, connected, tokenExpiresAt, mode, paused, problem }] }` |
| `POST /library` | Hand slides to an influencer. `201 { item, created: true }` new, `200 { item, created: false }` same ref again. |
| `GET /library?prefix=kickshot:` | `{ items: [ItemView] }`: every handed-off item with its post's live state (≤ 500, newest first). |
| `POST /library/cancel` | `{ influencer, externalRef }` → withdraws an item whose post hasn't started publishing. `409 ALREADY_OUT` otherwise. |
| `GET /conversations?since=ISO&limit=200` | `{ threads: [ThreadView] }`: DM and comment threads across influencers (default: last 14 days). |
| `GET /insights` | `{ influencers: [{ influencer, username, followers, followersDelta7d, posts7d, posts30d, engagement30d, topPost30d, messages7d }], at }` |

### `POST /library`

```json
{
  "externalRef": "kickshot:2026-12-07-air-jordan-4-black-cat:zurikarale",
  "influencer": "zurikarale",
  "title": "Air Jordan 4 Black Cat",
  "notes": "Sizes 42, 43. 180,000 UGX. Order: DM @feetbitgroup.",
  "imageUrls": ["https://pub-….r2.dev/distribute/…jpg"],
  "scheduledFor": "2026-12-07T17:30:00Z",
  "caption": "optional verbatim caption",
  "aiGenerated": false
}
```

- `influencer`: Instagram username (with or without `@`) or slug.
- `imageUrls`: 1–10, **https on an allowed host** (`AGENT_SERVICE_MEDIA_HOSTS`, comma list, `*.` = any subdomain; default `*.r2.dev,media.feetbitsneakers.com,feetbitsneakers.com`). Anything else is `422 MEDIA_HOST` and is never fetched.
- `scheduledFor`: missing or under a minute away → two minutes from now.
- `caption`: missing → written in the influencer's own voice from `title` + `notes` (the only facts it may state; numbers not in the notes are flagged). Present → used verbatim (persona hashtag budget still applies, ≤ 5 in total).
- `aiGenerated`: Meta's AI label for this post. KickShot sends `false` for real product photos and `true` for AI renders.

The item goes through the normal library path: hosted as feed JPEGs, a `library` post with the item's time, the safety check and the
review gate (an influencer in `human_approval` waits for approval; `autonomous` posts at the time), then the duplicate-proof publisher.

### `ItemView`

```json
{ "externalRef": "…", "influencer": "zuri", "username": "zurikarale", "title": "…", "status": "planned",
  "scheduledFor": "…", "post": { "id": "…", "status": "approved", "caption": "…", "permalink": null, "publishedAt": null, "error": null },
  "error": null, "createdAt": "…" }
```

`status` is the library item's (`ready | planned | posted | failed | archived`); `post.status` is the post's
(`composing | awaiting_review | approved | publishing | published | failed | rejected | qc_failed | dry_run`).

## Errors

`{ error, code?, issues? }`, `Cache-Control: no-store`.

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_JSON`, `INVALID_INPUT` (+ `issues`) | Body isn't JSON / fails the schema |
| 401 | `UNAUTHORIZED` | Missing or wrong token |
| 404 | `NOT_FOUND` | Cancel: no such item |
| 409 | `ALREADY_OUT` | Cancel: it is publishing or published |
| 422 | `UNKNOWN_INFLUENCER`, `NOT_CONNECTED`, `MEDIA_HOST`, `MEDIA_FETCH`, `REJECTED` | The hand-off can't be done as asked |
| 503 | `NOT_CONFIGURED` | `AGENT_SERVICE_TOKEN_SHA256` unset |
