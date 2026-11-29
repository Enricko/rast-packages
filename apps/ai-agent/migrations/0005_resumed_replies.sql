-- How often a reply went on by itself after AI Agent stopped while it was
-- being written (RAST restarting, an update): see run::recover, which stops
-- going on after a few times (an app that keeps failing on it).
ALTER TABLE ai_messages ADD COLUMN resumed INTEGER NOT NULL DEFAULT 0;
