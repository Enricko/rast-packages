-- Server-enforced read-only Plan mode and /compact conversation summaries.
ALTER TABLE ai_conversations ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_conversations ADD COLUMN compacted_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_conversations ADD COLUMN compacted_up_to INTEGER NOT NULL DEFAULT 0;
