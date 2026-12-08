//! The session's tabs as the window shows them: what Chrome reports through
//! `Target.*` events, at most [`MAX_TABS`] pages, and which one is in front.

use std::collections::VecDeque;

use serde::Serialize;
use serde_json::Value;

use crate::cdp::Event;

/// Tabs open at once (§18.2, Limits).
pub const MAX_TABS: usize = 10;

/// Target ids kept out of the strip, the newest last.
const SKIPPED: usize = 64;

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
    /// Targets that never become tabs: the spare blank ones closing at the
    /// start and those closed for the cap.
    skipped: VecDeque<String>,
}

/// What an event did to the list.
#[derive(Debug, Default, PartialEq)]
pub struct Change {
    /// The list, a title, an address or the front tab differs now.
    pub changed: bool,
    /// Tabs over the cap: Chrome opened them (a page's popups); close them.
    pub close: Vec<String>,
    /// The front tab changed by itself (a tab opened, or the front one
    /// closed): Chrome is told to show this one, so the picture and the
    /// window's strip agree.
    pub front: Option<String>,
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

    /// Targets that never become tabs (see [`Tabs::skipped`]).
    pub fn skip(&mut self, ids: &[String]) {
        for id in ids {
            self.skipped.push_back(id.clone());
            if self.skipped.len() > SKIPPED {
                self.skipped.pop_front();
            }
        }
    }

    /// A target to show after all (a blank tab that would not close).
    pub fn unskip(&mut self, id: &str) {
        self.skipped.retain(|s| s != id);
    }

    /// Applies a `Target.*` event.
    pub fn apply(&mut self, event: &Event) -> Change {
        let mut change = Change::default();
        match event.method.as_str() {
            "Target.targetCreated" => {
                if let Some(tab) = page_info(&event.params["targetInfo"]) {
                    if self.contains(&tab.id) || self.skipped.contains(&tab.id) {
                        return change;
                    }
                    if self.tabs.len() >= MAX_TABS {
                        self.over_cap(tab.id, &mut change);
                        return change;
                    }
                    self.active = Some(tab.id.clone());
                    change.front = Some(tab.id.clone());
                    self.tabs.push(tab);
                    change.changed = true;
                }
            }
            "Target.targetInfoChanged" => {
                let Some(info) = page_info(&event.params["targetInfo"]) else {
                    // A tab that turned out to be Chrome's own UI (or no
                    // page at all) leaves the strip.
                    if let Some(id) = event.params["targetInfo"]["targetId"].as_str()
                        && self.contains(id)
                    {
                        self.skip(&[id.to_string()]);
                        self.remove(id, &mut change);
                    }
                    return change;
                };
                if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == info.id) {
                    if *tab != info {
                        *tab = info;
                        change.changed = true;
                    }
                } else if !self.skipped.contains(&info.id) {
                    // A page Chrome told of first as something else (a
                    // prerendered page, should Chrome report one): every page
                    // Chrome shows is in the strip, behind the front tab.
                    if self.tabs.len() >= MAX_TABS {
                        self.over_cap(info.id, &mut change);
                    } else {
                        self.tabs.push(info);
                        change.changed = true;
                    }
                }
            }
            "Target.targetDestroyed" => {
                if let Some(id) = event.params["targetId"].as_str() {
                    self.remove(id, &mut change);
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

    /// Takes a tab out of the strip; the neighbour takes the front if it was
    /// there, as in Chrome's strip.
    fn remove(&mut self, id: &str, change: &mut Change) {
        let Some(at) = self.tabs.iter().position(|t| t.id == id) else {
            return;
        };
        self.tabs.remove(at);
        self.attached.retain(|(t, _)| t != id);
        if self.active.as_deref() == Some(id) {
            self.active = self
                .tabs
                .get(at)
                .or_else(|| self.tabs.last())
                .map(|t| t.id.clone());
            change.front = self.active.clone();
        }
        change.changed = true;
    }

    /// A tab over the cap (a page's popups): Chrome closes it, and it stays
    /// out of the strip while it goes.
    fn over_cap(&mut self, id: String, change: &mut Change) {
        self.skip(std::slice::from_ref(&id));
        change.close.push(id);
    }
}

/// A `targetInfo` of a tab: a page that is not a worker, a service worker,
/// the browser, a prerendered page (`subtype`) or Chrome's own UI.
pub fn page_info(info: &Value) -> Option<Tab> {
    if info["type"].as_str() != Some("page")
        || info["subtype"].as_str().is_some_and(|s| !s.is_empty())
        || browser_ui(info["url"].as_str().unwrap_or(""))
    {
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

/// Chrome's own surfaces (the omnibox popup, tab search) are WebUI pages at
/// `chrome://<name>.top-chrome/`. The policy blocks `chrome://`, which turns
/// their type from `browser_ui` into `page`: their address tells them apart.
/// A DevTools window (`devtools://`, shut by `--kiosk` and the policy) would
/// be one too, and is never taken for a tab.
fn browser_ui(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    if scheme.eq_ignore_ascii_case("devtools") {
        return true;
    }
    if !scheme.eq_ignore_ascii_case("chrome") && !scheme.eq_ignore_ascii_case("chrome-untrusted") {
        return false;
    }
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    host.to_ascii_lowercase().ends_with(".top-chrome")
}

/// Blank tabs that only take room: Chrome restores the last tabs and opens
/// `about:blank` on top at each start. With other tabs open every blank one
/// goes; with only blank ones, all but the first.
pub fn spare_blanks(pages: &[Tab]) -> Vec<String> {
    let blank: Vec<&Tab> = pages.iter().filter(|t| t.url == "about:blank").collect();
    let skip = usize::from(blank.len() == pages.len());
    blank.into_iter().skip(skip).map(|t| t.id.clone()).collect()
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
    fn closing_the_front_tab_brings_up_its_neighbour() {
        let mut tabs = Tabs::default();
        for id in ["A", "B", "C"] {
            tabs.apply(&created(id, "page"));
        }
        tabs.set_active("B");
        let change = tabs.apply(&ev("Target.targetDestroyed", json!({"targetId": "B"})));
        // The one on its right, as Chrome does; Chrome is told to show it.
        assert_eq!(tabs.active(), Some("C"));
        assert_eq!(change.front.as_deref(), Some("C"));
        // A tab behind the front one closes without a change of front.
        tabs.apply(&created("D", "page"));
        tabs.set_active("C");
        let change = tabs.apply(&ev("Target.targetDestroyed", json!({"targetId": "A"})));
        assert_eq!(change.front, None);
        assert_eq!(tabs.active(), Some("C"));
    }

    #[test]
    fn a_new_tab_is_brought_to_the_front() {
        let mut tabs = Tabs::default();
        assert_eq!(
            tabs.apply(&created("A", "page")).front.as_deref(),
            Some("A")
        );
        assert_eq!(
            tabs.apply(&created("B", "page")).front.as_deref(),
            Some("B")
        );
        assert_eq!(tabs.apply(&created("B", "page")).front, None);
    }

    #[test]
    fn chrome_ui_and_prerendered_pages_are_no_tabs() {
        let mut tabs = Tabs::default();
        let page = |id: &str, url: &str, subtype: Option<&str>| {
            let mut info = json!({"targetId": id, "type": "page", "title": url, "url": url});
            if let Some(s) = subtype {
                info["subtype"] = json!(s);
            }
            ev("Target.targetCreated", json!({"targetInfo": info}))
        };
        for (id, url) in [
            ("O1", "chrome://omnibox-popup.top-chrome/"),
            (
                "O2",
                "chrome://omnibox-popup.top-chrome/omnibox_popup_aim.html",
            ),
            ("T1", "chrome://tab-search.top-chrome/?x"),
            ("U1", "chrome-untrusted://compose.top-chrome/"),
            ("C1", "CHROME://Omnibox-Popup.Top-Chrome/"),
            ("D1", "devtools://devtools/bundled/devtools_app.html?x"),
        ] {
            assert!(!tabs.apply(&page(id, url, None)).changed, "{url}");
        }
        assert!(
            !tabs
                .apply(&page("P", "https://example.org/", Some("prerender")))
                .changed
        );
        // Look-alikes are pages.
        assert!(
            tabs.apply(&page("A", "https://top-chrome.example/", None))
                .changed
        );
        assert!(tabs.apply(&page("B", "chrome://settings/", None)).changed);
        assert!(
            tabs.apply(&page("E", "https://x.example/", Some("")))
                .changed
        );
        assert_eq!(tabs.len(), 3);
    }

    fn gone(id: &str) -> Event {
        ev("Target.targetDestroyed", json!({"targetId": id}))
    }

    fn ids(tabs: &Tabs) -> Vec<&str> {
        tabs.list().iter().map(|t| t.id.as_str()).collect()
    }

    fn changed_to_page(id: &str) -> Event {
        ev(
            "Target.targetInfoChanged",
            json!({"targetInfo": {"targetId": id, "type": "page", "title": "Result",
                "url": "https://result.example/"}}),
        )
    }

    #[test]
    fn a_page_told_of_first_by_a_change_joins_behind_the_front_tab() {
        let mut tabs = Tabs::default();
        tabs.apply(&created("A", "page"));
        // Prerendered: no tab yet.
        let prerender = ev(
            "Target.targetCreated",
            json!({"targetInfo": {"targetId": "P", "type": "page", "subtype": "prerender",
                "title": "", "url": "https://result.example/"}}),
        );
        assert!(!tabs.apply(&prerender).changed);
        let change = tabs.apply(&changed_to_page("P"));
        assert!(change.changed);
        assert_eq!(change.front, None);
        assert_eq!(ids(&tabs), ["A", "P"]);
        assert_eq!(tabs.active(), Some("A"));
        // Chrome's own UI stays out that way too.
        let ui = ev(
            "Target.targetInfoChanged",
            json!({"targetInfo": {"targetId": "UI", "type": "page", "title": "",
                "url": "chrome://omnibox-popup.top-chrome/"}}),
        );
        assert!(!tabs.apply(&ui).changed);
        assert_eq!(tabs.len(), 2);
    }

    #[test]
    fn a_tab_that_turns_out_to_be_chrome_ui_leaves_the_strip() {
        let mut tabs = Tabs::default();
        for id in ["A", "B"] {
            tabs.apply(&created(id, "page"));
        }
        let ui = |id: &str| {
            ev(
                "Target.targetInfoChanged",
                json!({"targetInfo": {"targetId": id, "type": "page", "title": "",
                    "url": "chrome://omnibox-popup.top-chrome/"}}),
            )
        };
        let change = tabs.apply(&ui("B"));
        assert!(change.changed);
        assert_eq!(ids(&tabs), ["A"]);
        assert_eq!(change.front.as_deref(), Some("A"));
        // It stays out, and an unknown one changes nothing.
        assert!(!tabs.apply(&changed_to_page("B")).changed);
        assert!(!tabs.apply(&ui("Z")).changed);
    }

    #[test]
    fn tabs_closed_for_the_cap_stay_out() {
        let mut tabs = Tabs::default();
        for n in 0..MAX_TABS {
            tabs.apply(&created(&format!("T{n}"), "page"));
        }
        assert_eq!(tabs.apply(&created("X", "page")).close, ["X"]);
        assert_eq!(tabs.apply(&changed_to_page("Y")).close, ["Y"]);
        tabs.apply(&gone("T0"));
        // Their changes while Chrome closes them bring them back no more.
        assert!(!tabs.apply(&changed_to_page("X")).changed);
        assert!(!tabs.apply(&changed_to_page("Y")).changed);
        assert_eq!(tabs.len(), MAX_TABS - 1);
        // The list of them stays small.
        for n in 0..SKIPPED * 2 {
            tabs.skip(&[format!("S{n}")]);
        }
        assert_eq!(tabs.skipped.len(), SKIPPED);
    }

    #[test]
    fn skipped_targets_never_become_tabs() {
        let mut tabs = Tabs::default();
        tabs.skip(&["B1".to_string(), "B2".to_string()]);
        assert!(!tabs.apply(&created("B1", "page")).changed);
        assert!(tabs.apply(&created("A", "page")).changed);
        assert!(!tabs.apply(&gone("B1")).changed);
        assert_eq!(ids(&tabs), ["A"]);
        // One that would not close is shown after all.
        tabs.unskip("B2");
        assert!(tabs.apply(&created("B2", "page")).changed);
    }

    #[test]
    fn spare_blank_tabs_are_picked() {
        let tab = |id: &str, url: &str| Tab {
            id: id.into(),
            title: String::new(),
            url: url.into(),
        };
        // Restored tabs and the start page on top: the blank ones go.
        let pages = [
            tab("A", "https://mail.example/"),
            tab("B", "about:blank"),
            tab("C", "about:blank"),
        ];
        assert_eq!(spare_blanks(&pages), ["B", "C"]);
        // Only blank ones: the first stays.
        let pages = [tab("A", "about:blank"), tab("B", "about:blank")];
        assert_eq!(spare_blanks(&pages), ["B"]);
        assert!(spare_blanks(&[tab("A", "about:blank")]).is_empty());
        assert!(spare_blanks(&[tab("A", "https://x.example/")]).is_empty());
        assert!(spare_blanks(&[]).is_empty());
    }

    #[test]
    fn closing_the_last_front_tab_brings_up_the_one_before() {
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
                close: vec!["EXTRA".into()],
                front: None,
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
