-- RAST AI makes agents and skills itself, for every account; skills are
-- offered to every chat as a catalog; background work's news is kept until
-- a reply reads it (and an idle chat goes on by itself).

-- Who made a skill: an administrator in Settings ('admin', created_by NULL
-- for those made before), or RAST AI in a chat ('ai', created_by its account).
ALTER TABLE ai_skills ADD COLUMN created_by INTEGER;
ALTER TABLE ai_skills ADD COLUMN made_by TEXT NOT NULL DEFAULT 'admin'
    CHECK (made_by IN ('admin', 'ai'));
ALTER TABLE ai_skills ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
-- RAST AI picks it by itself (its description is in every chat's catalog).
ALTER TABLE ai_skills ADD COLUMN model_invocable INTEGER NOT NULL DEFAULT 1;
-- People start it with /name.
ALTER TABLE ai_skills ADD COLUMN user_invocable INTEGER NOT NULL DEFAULT 1;

-- Agents likewise; 'builtin' ones (Explorer, Worker) come with RAST AI and
-- are written again at every start (only `enabled` is the administrator's).
ALTER TABLE ai_agents ADD COLUMN created_by INTEGER;
ALTER TABLE ai_agents ADD COLUMN made_by TEXT NOT NULL DEFAULT 'admin'
    CHECK (made_by IN ('admin', 'ai', 'builtin'));

INSERT OR IGNORE INTO ai_agents (id, name, description, system_prompt, skills, tools, enabled,
                                 made_by, created_at, updated_at)
VALUES ('builtin-explorer', 'Explorer', '', '', '[]', '[]', 1, 'builtin', 0, 0),
       ('builtin-worker', 'Worker', '', '', '[]', NULL, 1, 'builtin', 0, 0);

-- News from a chat's background work (a subagent or a background process
-- that ended), until a reply of the chat reads it.
CREATE TABLE ai_notices (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT    NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
    kind            TEXT    NOT NULL CHECK (kind IN ('subagent', 'job')),
    text            TEXT    NOT NULL,
    -- The account whose work it was (the reply that goes on runs as it).
    user_id         INTEGER NOT NULL,
    created_at      INTEGER NOT NULL,
    delivered_at    INTEGER
);
CREATE INDEX ai_notices_waiting ON ai_notices(conversation_id) WHERE delivered_at IS NULL;
