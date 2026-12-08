//! The session's tabs as the window shows them: what Chrome reports through
//! `Target.*` events, at most [`MAX_TABS`] pages, and which one is in front.

use serde::Serialize;
use serde_json::Value;

use crate::cdp::Event;

/// Tabs open at once (§18.2, Limits).
pub const MAX_TABS: usize = 10;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Tab {
    pub id: String,
    pub title: String,
    pub url: String,
}

#[derive(Debug, Default)]
pub struct Tabs {
    /// In the order Chrome created them.
    tabs: Vec<Tab>,
    active: Option<String>,
    /// `(target id, CDP session id)` of the tabs we attached to.
    attached: Vec<(String, String)>,
}

/// What an event did to the list.
#[derive(Debug, Default, PartialEq)]
pub struct Change {
    /// The list, a title, an address or the front tab differs now.
    pub changed: bool,
    /// Tabs over the cap: Chrome opened them (a page's popups); close them.
    pub close: Vec<String>,
}

impl Tabs {
    pub fn list(&self) -> &[Tab] {
        &self.tabs
    }

    pub fn active(&self) -> Option<&str> {
        self.active.as_deref()
    }

    pub fn contains(&self, id: &str) -> bool {
        self.tabs.iter().any(|t| t.id == id)
    }

    pub fn len(&self) -> usize {
        self.tabs.len()
    }

    pub fn set_active(&mut self, id: &str) -> bool {
        if self.contains(id) && self.active.as_deref() != Some(id) {
            self.active = Some(id.to_string());
            true
        } else {
            false
        }
    }

    /// The CDP session for a tab, when we attached to it.
    pub fn session_for(&self, id: &str) -> Option<&str> {
        self.attached
            .iter()
            .find(|(target, _)| target == id)
            .map(|(_, session)| session.as_str())
    }

    pub fn remember_session(&mut self, target: &str, session: &str) {
        self.attached.retain(|(t, _)| t != target);
        self.attached
            .push((target.to_string(), session.to_string()));
    }

    /// Applies a `Target.*` event.
    pub fn apply(&mut self, event: &Event) -> Change {
        let mut change = Change::default();
        match event.method.as_str() {
            "Target.targetCreated" => {
                if let Some(tab) = page_info(&event.params["targetInfo"]) {
                    if self.contains(&tab.id) {
                        return change;
                    }
                    if self.tabs.len() >= MAX_TABS {
                        change.close.push(tab.id);
                        return change;
                    }
                    self.active = Some(tab.id.clone());
                    self.tabs.push(tab);
                    change.changed = true;
                }
            }
            "Target.targetInfoChanged" => {
                if let Some(info) = page_info(&event.params["targetInfo"])
                    && let Some(tab) = self.tabs.iter_mut().find(|t| t.id == info.id)
                    && *tab != info
                {
                    *tab = info;
                    change.changed = true;
                }
            }
            "Target.targetDestroyed" => {
                if let Some(id) = event.params["targetId"].as_str()
                    && let Some(at) = self.tabs.iter().position(|t| t.id == id)
                {
                    self.tabs.remove(at);
                    self.attached.retain(|(t, _)| t != id);
                    if self.active.as_deref() == Some(id) {
                        self.active = self.tabs.last().map(|t| t.id.clone());
                    }
                    change.changed = true;
                }
            }
            "Target.detachedFromTarget" => {
                if let Some(session) = event.params["sessionId"].as_str() {
                    self.attached.retain(|(_, s)| s != session);
                }
            }
            _ => {}
        }
        change
    }
}

/// A `targetInfo` of a page (not a worker, a service worker or the browser).
fn page_info(info: &Value) -> Option<Tab> {
    if info["type"].as_str() != Some("page") {
        return None;
    }
    Some(Tab {
        id: info["targetId"].as_str()?.to_string(),
        title: info["title"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(300)
            .collect(),
        url: info["url"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(4096)
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(method: &str, params: Value) -> Event {
        Event {
            method: method.into(),
            params,
            session_id: None,
        }
    }

    fn created(id: &str, kind: &str) -> Event {
        ev(
            "Target.targetCreated",
            json!({"targetInfo": {"targetId": id, "type": kind, "title": "t", "url": "about:blank"}}),
        )
    }

    #[test]
    fn pages_join_and_the_newest_is_in_front() {
        let mut tabs = Tabs::default();
        assert!(tabs.apply(&created("A", "page")).changed);
        assert!(tabs.apply(&created("B", "page")).changed);
        assert_eq!(tabs.list().len(), 2);
        assert_eq!(tabs.active(), Some("B"));
        // The same tab again changes nothing.
        assert!(!tabs.apply(&created("B", "page")).changed);
        assert_eq!(tabs.len(), 2);
    }

    #[test]
    fn workers_and_the_browser_are_no_tabs() {
        let mut tabs = Tabs::default();
        for kind in ["service_worker", "browser", "iframe", "background_page"] {
            assert!(!tabs.apply(&created("W", kind)).changed, "{kind}");
        }
        assert_eq!(tabs.len(), 0);
    }

    #[test]
    fn titles_and_addresses_follow_chrome() {
        let mut tabs = Tabs::default();
        tabs.apply(&created("A", "page"));
        let changed = tabs.apply(&ev(
            "Target.targetInfoChanged",
            json!({"targetInfo": {"targetId": "A", "type": "page", "title": "Docs", "url": "https://example.org/"}}),
        ));
        assert!(changed.changed);
        assert_eq!(tabs.list()[0].title, "Docs");
        assert_eq!(tabs.list()[0].url, "https://example.org/");
        // The same info again: nothing changed.
        let again = tabs.apply(&ev(
            "Target.targetInfoChanged",
            json!({"targetInfo": {"targetId": "A", "type": "page", "title": "Docs", "url": "https://example.org/"}}),
        ));
        assert!(!again.changed);
    }

    #[test]
    fn closing_the_front_tab_brings_up_the_last_one() {
        let mut tabs = Tabs::default();
        for id in ["A", "B", "C"] {
            tabs.apply(&created(id, "page"));
        }
        tabs.remember_session("C", "S-C");
        assert!(
            tabs.apply(&ev("Target.targetDestroyed", json!({"targetId": "C"})))
                .changed
        );
        assert_eq!(tabs.active(), Some("B"));
        assert_eq!(tabs.session_for("C"), None);
        assert!(
            tabs.apply(&ev("Target.targetDestroyed", json!({"targetId": "A"})))
                .changed
        );
        assert_eq!(tabs.active(), Some("B"));
        // An unknown tab changes nothing.
        assert!(
            !tabs
                .apply(&ev("Target.targetDestroyed", json!({"targetId": "Z"})))
                .changed
        );
    }

    #[test]
    fn the_eleventh_tab_is_closed_again() {
        let mut tabs = Tabs::default();
        for n in 0..MAX_TABS {
            tabs.apply(&created(&format!("T{n}"), "page"));
        }
        let change = tabs.apply(&created("EXTRA", "page"));
        assert_eq!(
            change,
            Change {
                changed: false,
                close: vec!["EXTRA".into()]
            }
        );
        assert_eq!(tabs.len(), MAX_TABS);
        assert!(!tabs.contains("EXTRA"));
    }

    #[test]
    fn sessions_are_kept_per_tab_until_chrome_detaches() {
        let mut tabs = Tabs::default();
        tabs.apply(&created("A", "page"));
        tabs.remember_session("A", "S1");
        tabs.remember_session("A", "S2");
        assert_eq!(tabs.session_for("A"), Some("S2"));
        tabs.apply(&ev("Target.detachedFromTarget", json!({"sessionId": "S2"})));
        assert_eq!(tabs.session_for("A"), None);
    }

    #[test]
    fn set_active_needs_a_known_tab() {
        let mut tabs = Tabs::default();
        tabs.apply(&created("A", "page"));
        tabs.apply(&created("B", "page"));
        assert!(tabs.set_active("A"));
        assert!(!tabs.set_active("A"));
        assert!(!tabs.set_active("nope"));
    }
}
