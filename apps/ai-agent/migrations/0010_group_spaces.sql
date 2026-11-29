-- Group spaces (see src/spaces.rs): a group whose shared workspace is on
-- in RAST has a space of its own. Its chats belong to the group: every
-- member opens them and sends in them. Who sent each message (NULL: the
-- chat's owner, as before). The group's memory is kept in ai_memories under
-- user_id = -group_id (and its choices in ai_memory_prefs likewise).
ALTER TABLE ai_conversations ADD COLUMN group_id INTEGER;
CREATE INDEX ai_conversations_group ON ai_conversations(group_id, updated_at DESC);
ALTER TABLE ai_messages ADD COLUMN user_id INTEGER;
