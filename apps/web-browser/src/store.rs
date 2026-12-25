//! What an account set for its browser: the search engine and the pages on
//! its start page. One small file per account, in the app's own folder.
//! Which pages people open is kept nowhere here.

use std::io::ErrorKind;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

const FAVORITES_MAX: usize = 24;
const TITLE_MAX: usize = 80;
const URL_MAX: usize = 2048;

/// Where the address bar looks words up.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Search {
    Google,
    #[default]
    Bing,
    Duckduckgo,
    Brave,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Favorite {
    pub title: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    pub search: Search,
    pub favorites: Vec<Favorite>,
}

/// What an account begins with: a start page that leads somewhere.
impl Default for Settings {
    fn default() -> Self {
        let page = |title: &str, url: &str| Favorite {
            title: title.into(),
            url: url.into(),
        };
        Self {
            search: Search::default(),
            favorites: vec![
                page("Google", "https://www.google.com/"),
                page("YouTube", "https://www.youtube.com/"),
                page("Wikipedia", "https://www.wikipedia.org/"),
                page("GitHub", "https://github.com/"),
            ],
        }
    }
}

impl Settings {
    /// Why these cannot be kept, in words for the window.
    pub fn problem(&self) -> Option<&'static str> {
        if self.favorites.len() > FAVORITES_MAX {
            return Some("the start page holds up to 24 pages");
        }
        for page in &self.favorites {
            let title = page.title.trim();
            if title.is_empty()
                || title.chars().count() > TITLE_MAX
                || title.chars().any(char::is_control)
            {
                return Some("a page needs a name of 1 to 80 characters");
            }
            let web = page.url.starts_with("https://") || page.url.starts_with("http://");
            if !web || page.url.len() > URL_MAX || page.url.chars().any(char::is_control) {
                return Some("a page needs an address that starts with http:// or https://");
            }
        }
        None
    }
}

pub struct Store {
    folder: PathBuf,
    /// One change at a time.
    changing: Mutex<()>,
}

impl Store {
    /// The accounts' files are in `data/accounts`.
    pub fn open(data: PathBuf) -> std::io::Result<Self> {
        let folder = data.join("accounts");
        std::fs::create_dir_all(&folder)?;
        Ok(Self {
            folder,
            changing: Mutex::new(()),
        })
    }

    pub async fn settings(&self, user: i64) -> std::io::Result<Settings> {
        match tokio::fs::read(self.folder.join(format!("{user}.json"))).await {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Settings::default()),
            Err(e) => Err(e),
        }
    }

    pub async fn keep(&self, user: i64, settings: &Settings) -> std::io::Result<()> {
        let _one = self.changing.lock().await;
        let bytes = serde_json::to_vec(settings)?;
        let new = self.folder.join(format!("{user}.new"));
        tokio::fs::write(&new, bytes).await?;
        tokio::fs::rename(&new, self.folder.join(format!("{user}.json"))).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(title: &str, url: &str) -> Favorite {
        Favorite {
            title: title.into(),
            url: url.into(),
        }
    }

    #[tokio::test]
    async fn each_account_keeps_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().into()).unwrap();
        assert_eq!(store.settings(1).await.unwrap(), Settings::default());
        let mine = Settings {
            search: Search::Google,
            favorites: vec![page("Shop", "http://localhost:3001/")],
        };
        store.keep(1, &mine).await.unwrap();
        assert_eq!(store.settings(1).await.unwrap(), mine);
        assert_eq!(store.settings(2).await.unwrap(), Settings::default());
        // A file that broke starts over.
        std::fs::write(dir.path().join("accounts/1.json"), "{").unwrap();
        assert_eq!(store.settings(1).await.unwrap(), Settings::default());
    }

    #[test]
    fn only_web_pages_go_on_the_start_page() {
        let with = |favorites| Settings {
            favorites,
            ..Settings::default()
        };
        assert_eq!(
            with(vec![page("A", "https://example.com/")]).problem(),
            None
        );
        for bad in [
            page("", "https://example.com/"),
            page("a\nb", "https://example.com/"),
            page("A", "javascript:alert(1)"),
            page("A", "file:///etc/passwd"),
            page("A", "https://example.com/\n"),
        ] {
            assert!(with(vec![bad.clone()]).problem().is_some(), "{bad:?}");
        }
        assert!(
            with(vec![page("A", "https://example.com/"); 25])
                .problem()
                .is_some()
        );
    }
}
