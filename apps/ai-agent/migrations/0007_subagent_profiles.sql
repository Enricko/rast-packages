-- Distinguish temporary ad-hoc subagents from main-agent subagents and allow
-- promoting a temporary subagent into a permanent main agent (`ai_agents`).
ALTER TABLE ai_conversations ADD COLUMN subagent_kind TEXT NOT NULL DEFAULT 'temporary';
ALTER TABLE ai_conversations ADD COLUMN subagent_prompt TEXT NOT NULL DEFAULT '';
ALTER TABLE ai_conversations ADD COLUMN promoted_agent_id TEXT REFERENCES ai_agents(id) ON DELETE SET NULL;
