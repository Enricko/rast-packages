-- A group's chat keeps each member's own tools that run without asking:
-- they apply to the replies to that member's messages only, which run with
-- that member's tools ({"<account id>": ["tool", …]}).
ALTER TABLE ai_conversations ADD COLUMN member_tools TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(member_tools));

-- The one list a group's chat had applied to every member, and whose choice
-- it was is not known: those chats ask again until each member picks.
UPDATE ai_conversations SET allowed_tools = '[]' WHERE group_id IS NOT NULL;
