-- v1.0.32: which comment type the scout drafted (add_a_fact, real_question, one_liner, ...).
ALTER TABLE engagement_drafts ADD COLUMN IF NOT EXISTS comment_type text;
