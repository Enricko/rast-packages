//! What the address bar's text opens: an address, or a search.

use url::Url;

const SEARCH: &str = "https://www.google.com/search";
/// An address longer than this is refused (Chrome's own limit is 2 MiB).
const MAX_LEN: usize = 8192;

/// The page the text opens, or why it opens none.
#[derive(Debug, PartialEq)]
pub enum Opens {
    Page(String),
    /// A scheme the window offers no way into (`javascript:`, `file:`, …).
    Refused,
    Empty,
}

pub fn open(text: &str) -> Opens {
    let text = text.trim();
    if text.is_empty() {
        return Opens::Empty;
    }
    if text.len() > MAX_LEN || text.chars().any(char::is_control) {
        return Opens::Refused;
    }
    if text.eq_ignore_ascii_case("about:blank") {
        return Opens::Page("about:blank".into());
    }
    if let Some((scheme, _)) = text.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        return match scheme.as_str() {
            "http" | "https" => match Url::parse(text) {
                Ok(url) if url.host_str().is_some() => Opens::Page(url.into()),
                _ => Opens::Refused,
            },
            _ => Opens::Refused,
        };
    }
    // `javascript:alert(1)`, `data:…`, `file:…`, `chrome:…`, `view-source:…`
    // have a scheme and no host part; `localhost:3000` and `host.example:8080`
    // are host and port.
    if let Some((head, tail)) = text.split_once(':')
        && !head.is_empty()
        && head.bytes().all(|b| b.is_ascii_alphabetic())
        && !head.eq_ignore_ascii_case("localhost")
        && !tail.starts_with(|c: char| c.is_ascii_digit())
        && !tail.starts_with(' ')
    {
        return Opens::Refused;
    }
    let looks_like_host = !text.contains(char::is_whitespace)
        && (text.contains('.') || text.starts_with("localhost"))
        && !text.starts_with('.')
        && !text.ends_with('.');
    if looks_like_host {
        if let Ok(url) = Url::parse(&format!("https://{text}"))
            && url.host_str().is_some()
        {
            return Opens::Page(url.into());
        }
        return Opens::Refused;
    }
    let mut search = Url::parse(SEARCH).expect("a fixed address");
    search.query_pairs_mut().append_pair("q", text);
    Opens::Page(search.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(text: &str) -> String {
        match open(text) {
            Opens::Page(url) => url,
            other => panic!("{text:?} gave {other:?}"),
        }
    }

    #[test]
    fn addresses_open_as_typed() {
        assert_eq!(
            page("https://example.org/a?b=1"),
            "https://example.org/a?b=1"
        );
        assert_eq!(page("  http://example.org  "), "http://example.org/");
        assert_eq!(page("about:blank"), "about:blank");
    }

    #[test]
    fn a_bare_host_gets_https() {
        assert_eq!(page("example.org"), "https://example.org/");
        assert_eq!(
            page("en.wikipedia.org/wiki/Rust"),
            "https://en.wikipedia.org/wiki/Rust"
        );
        assert_eq!(page("localhost:3000"), "https://localhost:3000/");
        assert_eq!(page("example.org:8080/x"), "https://example.org:8080/x");
    }

    #[test]
    fn words_become_a_search() {
        assert_eq!(
            page("rust lang"),
            "https://www.google.com/search?q=rust+lang"
        );
        assert_eq!(
            page("what is 1.5 + 2"),
            "https://www.google.com/search?q=what+is+1.5+%2B+2"
        );
        assert_eq!(page("hello"), "https://www.google.com/search?q=hello");
        assert_eq!(page("a&b=c"), "https://www.google.com/search?q=a%26b%3Dc");
    }

    #[test]
    fn other_schemes_are_refused() {
        for text in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "data:text/html,hi",
            "file:///etc/passwd",
            "file://host/x",
            "chrome://settings",
            "view-source:https://example.org",
            "ftp://example.org",
            "blob:https://example.org/x",
        ] {
            assert_eq!(open(text), Opens::Refused, "{text}");
        }
    }

    #[test]
    fn empty_and_odd_text() {
        assert_eq!(open("   "), Opens::Empty);
        assert_eq!(open("a\u{0}b"), Opens::Refused);
        assert_eq!(open(&"a".repeat(MAX_LEN + 1)), Opens::Refused);
        assert_eq!(open("http://"), Opens::Refused);
    }
}
