-- GitHub for each account (see src/github.rs): the token an account got by
-- signing in to GitHub (device flow), sealed with the app's key, and who it
-- is on GitHub. One row per account; disconnecting deletes it.
CREATE TABLE ai_github (
    user_id      INTEGER PRIMARY KEY,
    token        TEXT    NOT NULL,
    github_id    INTEGER NOT NULL,
    login        TEXT    NOT NULL,
    name         TEXT    NOT NULL DEFAULT '',
    -- The address commits are authored with (GitHub's private noreply one).
    email        TEXT    NOT NULL DEFAULT '',
    avatar_url   TEXT    NOT NULL DEFAULT '',
    scopes       TEXT    NOT NULL DEFAULT '',
    connected_at INTEGER NOT NULL
);
