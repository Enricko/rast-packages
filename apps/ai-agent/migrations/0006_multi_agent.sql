-- Multi-agent subagent conversations: each spawned subagent is a full
-- persisted conversation linked to its parent, keeping its own message
-- history, tool calls, token counts and artifacts.
ALTER TABLE ai_conversations ADD COLUMN parent_id TEXT REFERENCES ai_conversations(id) ON DELETE CASCADE;
ALTER TABLE ai_conversations ADD COLUMN subagent_name TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_conversations ADD COLUMN subagent_task TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_conversations ADD COLUMN subagent_depth INTEGER NOT NULL DEFAULT 0;
CREATE INDEX ai_conversations_parent ON ai_conversations(parent_id, created_at);
