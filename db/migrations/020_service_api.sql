-- The service API (/api/service/v1) for KickShot Studio's FeetBit Command Center (v1.0.33).
--  * KickShot hands a posted pair's slides to an influencer's content library. external_ref
--    ("kickshot:<run>:<handle>") makes the hand-off idempotent: a retried call finds its item.
--  * posts.ai_generated: what Meta's AI label says. NULL keeps the old rule (generated media is
--    labelled); KickShot's real product photos say false, its AI renders say true.
ALTER TABLE library_items ADD COLUMN external_ref text;
ALTER TABLE library_items ADD COLUMN source text NOT NULL DEFAULT 'console' CHECK (source IN ('console', 'kickshot'));
CREATE UNIQUE INDEX library_items_external_ref ON library_items (influencer_id, external_ref) WHERE external_ref IS NOT NULL;
ALTER TABLE posts ADD COLUMN ai_generated boolean;
