//! The sites an account opens, for the start page's shortcuts: one entry
//! per site (scheme, host and port), counted each time one of its pages
//! opens. A site's name is its front page's title, once that page was open;
//! until then, the site part of its other pages' titles ("Article – Site").

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use url::Url;

/// Shortcuts on the start page.
pub const SHOWN: usize = 8;
/// Sites remembered per account (the least opened go first).
const KEPT: usize = 200;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Site {
    /// The site's front page.
    pub url: String,
    /// The front page's title; empty until it was open.
    #[serde(default)]
    pub title: String,
    /// The site's name from its other pages' titles (the window prefers
    /// the title, then names it knows).
    #[serde(default)]
    pub guess: String,
    pub visits: u64,
    /// When a page of it last opened (ms since 1970).
    pub last: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Sites {
    #[serde(default)]
    sites: HashMap<String, Site>,
}

impl Sites {
    /// A page of a site opened; `title` is the page's title.
    pub fn visit(&mut self, page: &Url, title: Option<String>, now: i64) {
        if !matches!(page.scheme(), "http" | "https") || page.host_str().is_none() {
            return;
        }
        let origin = page.origin().ascii_serialization();
        let site = self.sites.entry(origin.clone()).or_insert_with(|| Site {
            url: format!("{origin}/"),
            ..Site::default()
        });
        site.visits += 1;
        site.last = now;
        if let Some(title) = title.filter(|t| !t.is_empty()) {
            if page.path() == "/" {
                site.title = title;
            } else if let Some(name) = site_part(&title) {
                site.guess = name;
            }
        }
        while self.sites.len() > KEPT {
            let Some(least) = self
                .sites
                .iter()
                .min_by_key(|(_, s)| (s.visits, s.last))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.sites.remove(&least);
        }
    }

    /// The most opened sites, the most recent first among equals.
    pub fn top(&self) -> Vec<Site> {
        let mut all: Vec<Site> = self.sites.values().cloned().collect();
        all.sort_by(|a, b| b.visits.cmp(&a.visits).then(b.last.cmp(&a.last)));
        all.truncate(SHOWN);
        all
    }
}

/// The site's part of a page title, "Rust - Wikipedia" → "Wikipedia":
/// after the last separator, when it's short.
fn site_part(title: &str) -> Option<String> {
    let at = [" - ", " – ", " — ", " | ", " · ", " :: "]
        .iter()
        .filter_map(|sep| title.rfind(sep).map(|i| i + sep.len()))
        .max()?;
    let name = title[at..].trim();
    (!name.is_empty() && name.chars().count() <= 30).then(|| name.to_string())
}

/// The `<title>` of an HTML page (from its first 64 KiB), as text.
pub fn title_of(html: &[u8]) -> Option<String> {
    let head = String::from_utf8_lossy(&html[..html.len().min(64 * 1024)]);
    let lower = head.to_ascii_lowercase();
    let open = lower.find("<title")?;
    let start = open + lower[open..].find('>')? + 1;
    let end = start + lower[start..].find("</title")?;
    let text = head[start..end]
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&nbsp;", " ");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let text: String = text.chars().take(80).collect();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn sites_are_counted_once_per_page_and_named_by_their_front_page() {
        let mut sites = Sites::default();
        sites.visit(
            &url("https://en.wikipedia.org/wiki/Rust"),
            Some("Rust - Wikipedia".into()),
            1,
        );
        sites.visit(
            &url("https://en.wikipedia.org/wiki/Web"),
            Some("Web - Wikipedia".into()),
            2,
        );
        sites.visit(
            &url("https://news.ycombinator.com/"),
            Some("Hacker News".into()),
            3,
        );
        let top = sites.top();
        assert_eq!(top.len(), 2);
        assert_eq!(top[0].url, "https://en.wikipedia.org/");
        assert_eq!(top[0].visits, 2);
        assert_eq!(top[0].title, "");
        assert_eq!(top[0].guess, "Wikipedia", "named by its articles' titles");
        assert_eq!(top[1].title, "Hacker News");
        // The front page's own title wins.
        sites.visit(
            &url("https://en.wikipedia.org/"),
            Some("Wikipedia, the free encyclopedia".into()),
            5,
        );
        sites.visit(
            &url("https://en.wikipedia.org/wiki/X"),
            Some("X - Wikipedia".into()),
            6,
        );
        assert_eq!(sites.top()[0].title, "Wikipedia, the free encyclopedia");
        // Equal counts: the most recent first.
        let mut two = Sites::default();
        two.visit(&url("https://a.example/"), None, 1);
        two.visit(&url("https://b.example/"), None, 2);
        assert_eq!(two.top()[0].url, "https://b.example/");
    }

    #[test]
    fn only_web_pages_count_and_the_list_stays_short() {
        let mut sites = Sites::default();
        sites.visit(&url("data:text/plain,hi"), None, 1);
        assert!(sites.top().is_empty());
        for n in 0..(KEPT + 20) {
            sites.visit(&url(&format!("https://site{n}.example/")), None, n as i64);
        }
        assert_eq!(sites.sites.len(), KEPT);
        assert_eq!(sites.top().len(), SHOWN);
    }

    #[test]
    fn site_names_come_from_the_end_of_page_titles() {
        assert_eq!(
            site_part("Rust (programming language) - Wikipedia").as_deref(),
            Some("Wikipedia")
        );
        assert_eq!(site_part("Home | BBC News").as_deref(), Some("BBC News"));
        assert_eq!(site_part("One title only"), None);
        assert_eq!(
            site_part("A - this part is far too long to be the name of a site"),
            None
        );
    }

    #[test]
    fn titles_come_from_the_page() {
        let page =
            b"<!doctype html><html><head><meta charset=utf-8><TITLE>\n  Hacker &amp; News </TITLE>";
        assert_eq!(title_of(page).as_deref(), Some("Hacker & News"));
        assert_eq!(title_of(b"<html><body>no title</body></html>"), None);
        assert_eq!(title_of(b"<title></title>"), None);
    }
}
