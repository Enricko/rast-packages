-- Documents a workspace's chats search in (see src/documents.rs): what was
-- read of the files in a folder, per account. The text goes with the folder's
-- row, the file's, or the account's.
CREATE TABLE ai_document_folders (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL,
    path        TEXT    NOT NULL,
    searched_at INTEGER NOT NULL,
    UNIQUE (user_id, path)
);

-- A file as it was when it was read: another size or time reads it again.
-- `problem`: why nothing of it can be searched (empty: it can); `length`: the
-- characters kept of it.
CREATE TABLE ai_documents (
    id          INTEGER PRIMARY KEY,
    folder_id   INTEGER NOT NULL REFERENCES ai_document_folders(id) ON DELETE CASCADE,
    path        TEXT    NOT NULL,
    size        INTEGER NOT NULL,
    modified_at INTEGER NOT NULL,
    problem     TEXT    NOT NULL DEFAULT '',
    length      INTEGER NOT NULL DEFAULT 0,
    read_at     INTEGER NOT NULL,
    UNIQUE (folder_id, path)
);

-- Its passages, and where each is: "page 2", "slide 3", "line 40".
CREATE TABLE ai_document_parts (
    id          INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL REFERENCES ai_documents(id) ON DELETE CASCADE,
    place       TEXT    NOT NULL,
    content     TEXT    NOT NULL
);
CREATE INDEX ai_document_parts_document ON ai_document_parts(document_id);

CREATE VIRTUAL TABLE ai_document_search USING fts5(
    content,
    content = 'ai_document_parts',
    content_rowid = 'id',
    tokenize = 'porter unicode61 remove_diacritics 2'
);
CREATE TRIGGER ai_document_parts_added AFTER INSERT ON ai_document_parts BEGIN
    INSERT INTO ai_document_search(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER ai_document_parts_gone AFTER DELETE ON ai_document_parts BEGIN
    INSERT INTO ai_document_search(ai_document_search, rowid, content)
    VALUES ('delete', old.id, old.content);
END;
