//! Group spaces: a RAST group whose shared workspace is on (Control Panel →
//! Groups, RAST host API 7) has a space in AI Agent beside each member's own
//! chats.
//!
//! - Its chats belong to the group (`ai_conversations.group_id`): every
//!   member lists, opens and sends in them, and sees them live (their
//!   events go to the members: [`audience`]). Whoever started one is just a
//!   member; one who leaves the group loses it.
//! - A reply runs as the member who sent the message (`ai_messages.user_id`):
//!   their access, sign-ins (GitHub) and limits; only they answer its tool
//!   requests.
//! - New chats there work in the group's folder (`/shared/<group>`).
//! - The group keeps its own memory, in `ai_memories` under
//!   `user_id = -group_id` ([`memory_key`]); search_chats looks in the
//!   group's chats.

use std::{
    collections::HashMap,
    sync::{LazyLock, RwLock},
};

use serde_json::{json, Value};

use super::host::Agent;
use super::workspace::{Place, Scope};
use super::Conversation;

/// A group's space, for one of its members.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Space {
    pub group_id: i64,
    pub name: String,
    /// The group's shared folder, like `/shared/DEVELOPER`.
    pub folder: String,
}

impl Space {
    pub fn json(&self) -> Value {
        json!({"groupId": self.group_id, "name": self.name, "folder": self.folder})
    }

    /// Where its chats work: the group's folder.
    pub fn scope(&self) -> Scope {
        Scope {
            name: self.name.clone(),
            place: Place::Files,
            path: self.folder.clone(),
            start: None,
        }
    }
}

/// The spaces of the groups `user_id` is in (by name).
pub async fn of(state: &Agent, user_id: i64) -> Vec<Space> {
    let Ok(mine) = state.host.group_ids(user_id).await else {
        return Vec::new();
    };
    if mine.is_empty() {
        return Vec::new();
    }
    let Ok(groups) = state.host.groups().await else {
        return Vec::new();
    };
    groups
        .into_iter()
        .filter(|group| mine.contains(&group.id))
        .filter_map(|group| {
            Some(Space {
                folder: group.workspace?,
                group_id: group.id,
                name: group.name,
            })
        })
        .collect()
}

/// Group `group_id`'s space, when `user_id` is in it.
pub async fn get(state: &Agent, user_id: i64, group_id: i64) -> Option<Space> {
    of(state, user_id)
        .await
        .into_iter()
        .find(|space| space.group_id == group_id)
}

/// The group's members who can sign in.
pub async fn members(state: &Agent, group_id: i64) -> Vec<super::host::Account> {
    state
        .host
        .accounts()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|account| account.active && account.groups.contains(&group_id))
        .collect()
}

/// The group of a chat's space (none: one account's chat).
pub async fn group_of(pool: &sqlx::SqlitePool, conversation_id: &str) -> Option<i64> {
    sqlx::query_scalar::<_, Option<i64>>("SELECT group_id FROM ai_conversations WHERE id = ?")
        .bind(conversation_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .flatten()
}

/// Whose memory a chat uses: its group's, or the account's.
pub fn memory_key(group_id: Option<i64>, user_id: i64) -> i64 {
    match group_id {
        Some(group) => -group,
        None => user_id,
    }
}

// ------------------------------------------------------------ audience

/// Who hears a group chat's events: its group's members, by chat id.
static AUDIENCE: LazyLock<RwLock<HashMap<String, Vec<i64>>>> = LazyLock::new(Default::default);

/// Send `conversation`'s events (and its subagents') to its group's
/// members from now on (none for a chat of one account).
pub async fn tune(state: &Agent, conversation: &Conversation) {
    let Some(group) = conversation.group_id else {
        return;
    };
    let ids: Vec<i64> = members(state, group).await.iter().map(|m| m.id).collect();
    if let Ok(mut audience) = AUDIENCE.write() {
        audience.insert(conversation.id.clone(), ids);
    }
}

/// The members an event of a group chat goes to (`conversationId`,
/// `conversation.id` or `parentId` in its data), or none.
pub fn audience(data: &Value) -> Option<Vec<i64>> {
    let audience = AUDIENCE.read().ok()?;
    [
        &data["conversationId"],
        &data["conversation"]["id"],
        &data["parentId"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find_map(|id| audience.get(id).cloned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_chats_are_heard_by_their_members() {
        AUDIENCE
            .write()
            .unwrap()
            .insert("chat-g".into(), vec![2, 3]);
        assert_eq!(
            audience(&json!({"conversationId": "chat-g"})),
            Some(vec![2, 3])
        );
        assert_eq!(
            audience(&json!({"conversation": {"id": "chat-g"}})),
            Some(vec![2, 3])
        );
        assert_eq!(
            audience(&json!({"parentId": "chat-g", "conversationId": "sub"})),
            Some(vec![2, 3])
        );
        assert_eq!(audience(&json!({"conversationId": "mine"})), None);
        assert_eq!(memory_key(Some(4), 9), -4);
        assert_eq!(memory_key(None, 9), 9);
    }
}
