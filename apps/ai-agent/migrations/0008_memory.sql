-- Memory between chats (see src/memory.rs): short notes the agent keeps
-- about each account ("about": who they are and how they like to work;
-- "note": their projects, setup, decisions), and each account's choices.
CREATE TABLE ai_memories (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL,
    kind            TEXT    NOT NULL DEFAULT 'note' CHECK (kind IN ('about', 'note')),
    content         TEXT    NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
    -- The chat it was saved in (none: added in Settings, or the chat is gone).
    conversation_id TEXT    REFERENCES ai_conversations(id) ON DELETE SET NULL,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX ai_memories_user ON ai_memories(user_id, id);

-- No row: both on.
CREATE TABLE ai_memory_prefs (
    user_id      INTEGER PRIMARY KEY,
    remember     INTEGER NOT NULL DEFAULT 1,
    search_chats INTEGER NOT NULL DEFAULT 1
);
