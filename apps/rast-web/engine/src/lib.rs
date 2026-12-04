//! RAST Web's page engine: Blitz (HTML and CSS in Rust) draws web pages in
//! the person's own browser, compiled to WebAssembly and run in each page's
//! own worker (`ui/page/`). The page's scripts run there too, on the
//! device's JavaScript engine, against Blitz's DOM (`dom.rs`).
//!
//! The engine never reaches the network: every file a page needs is handed
//! to the worker ([`Bridge`]), which asks the package's server program
//! (`/api/rastweb/fetch`) and gives the answer back. Link clicks and form
//! posts become a [`Navigation`] the worker loads as a new page.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use blitz_traits::navigation::{NavigationOptions, NavigationProvider};
use blitz_traits::net::{Body, Bytes, EntryValue, NetHandler, NetProvider, Request};
use blitz_traits::shell::{ClipboardError, ShellProvider};
use cursor_icon::CursorIcon;

/// A file a page asked for, waiting for the worker.
#[derive(Debug, Clone, PartialEq)]
pub struct Fetch {
    pub id: u32,
    pub url: String,
}

/// A page to load next: a link, or a form sent with GET or POST.
#[derive(Debug, Clone, PartialEq)]
pub struct Navigation {
    pub url: String,
    pub method: String,
    /// The form's fields (urlencoded by the server program).
    pub form: Vec<(String, String)>,
}

/// What the page asked of its surroundings since the worker last looked.
#[derive(Default)]
pub struct Outbox {
    next: u32,
    requests: Vec<Fetch>,
    handlers: HashMap<u32, Box<dyn NetHandler>>,
    navigation: Option<Navigation>,
    redraw: bool,
    cursor: Option<CursorIcon>,
    clipboard: Option<String>,
}

/// The engine's link to the worker: Blitz's network, navigation and shell
/// providers, all writing to one [`Outbox`].
#[derive(Clone, Default)]
pub struct Bridge(Arc<Mutex<Outbox>>);

impl Bridge {
    fn with<T>(&self, f: impl FnOnce(&mut Outbox) -> T) -> T {
        let mut outbox = self.0.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut outbox)
    }

    /// The files asked for since the last call.
    pub fn take_requests(&self) -> Vec<Fetch> {
        self.with(|o| std::mem::take(&mut o.requests))
    }

    /// The page to load next, if a link or form asked for one.
    pub fn take_navigation(&self) -> Option<Navigation> {
        self.with(|o| o.navigation.take())
    }

    /// Hands a fetched file to the page that asked for it.
    pub fn provide(&self, id: u32, url: String, bytes: Vec<u8>) {
        if let Some(handler) = self.with(|o| o.handlers.remove(&id)) {
            handler.bytes(url, Bytes::from(bytes));
        }
    }

    /// Tells the page a file could not be had.
    pub fn fail(&self, id: u32, url: String, why: String) {
        if let Some(handler) = self.with(|o| o.handlers.remove(&id)) {
            handler.error(url, why);
        }
    }

    /// Whether the page changed since the last paint (and forgets it).
    pub fn take_redraw(&self) -> bool {
        self.with(|o| std::mem::take(&mut o.redraw))
    }

    pub fn waiting(&self) -> usize {
        self.with(|o| o.handlers.len())
    }

    pub fn cursor(&self) -> Option<CursorIcon> {
        self.with(|o| o.cursor)
    }

    pub fn take_clipboard(&self) -> Option<String> {
        self.with(|o| o.clipboard.take())
    }

    /// Forgets what the old page asked for (a new page replaces it).
    pub fn reset(&self) {
        self.with(|o| {
            o.requests.clear();
            o.handlers.clear();
            o.navigation = None;
        });
    }
}

impl NetProvider for Bridge {
    fn fetch(&self, _doc_id: usize, request: Request, handler: Box<dyn NetHandler>) {
        if !fetchable(request.url.as_str()) {
            handler.error(request.url.to_string(), "not a web address".into());
            return;
        }
        self.with(|o| {
            o.next = o.next.wrapping_add(1).max(1);
            let id = o.next;
            o.requests.push(Fetch {
                id,
                url: request.url.to_string(),
            });
            o.handlers.insert(id, handler);
        });
    }
}

impl NavigationProvider for Bridge {
    fn navigate_to(&self, options: NavigationOptions) {
        let url = options.url.to_string();
        if !navigable(&url) {
            return;
        }
        let form = match &options.document_resource {
            Body::Form(data) => data
                .iter()
                .map(|entry| {
                    let value = match &entry.value {
                        EntryValue::String(s) => s.clone(),
                        // Files are not sent from pages (no uploads yet).
                        EntryValue::File(_) | EntryValue::EmptyFile => String::new(),
                    };
                    (entry.name.clone(), value)
                })
                .collect(),
            _ => Vec::new(),
        };
        let method = options.method.as_str().to_ascii_uppercase();
        self.with(|o| {
            o.navigation = Some(Navigation { url, method, form });
        });
    }
}

impl ShellProvider for Bridge {
    fn request_redraw(&self) {
        self.with(|o| o.redraw = true);
    }

    fn set_cursor(&self, icon: Option<CursorIcon>) {
        self.with(|o| o.cursor = icon);
    }

    fn set_clipboard_text(&self, text: String) -> Result<(), ClipboardError> {
        self.with(|o| o.clipboard = Some(text));
        Ok(())
    }
}

/// Addresses a page's files may come from: the web, and `data:` (decoded in
/// the worker).
pub fn fetchable(url: &str) -> bool {
    let lower = url.trim_start().to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("data:")
}

/// Addresses a link or form may open: the web only (never `javascript:`,
/// `file:` or `data:`).
pub fn navigable(url: &str) -> bool {
    let lower = url.trim_start().to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://")
}

/// The CSS name of a cursor, for the canvas.
pub fn cursor_css(icon: Option<CursorIcon>) -> &'static str {
    icon.map_or("default", |icon| icon.name())
}

/// Text fields where Enter sends their form.
const TEXT_FIELDS: &[&str] = &[
    "text", "search", "email", "url", "tel", "password", "number",
];

/// Enter in a text field: the form to send and its default button (HTML's
/// implicit submission). Blitz itself sends only forms with one text field
/// and no button, so sign-in forms (a name and a password) need this.
/// `None` when the focused node is no text field, or its form has no
/// enabled send button (then Blitz's own rule applies).
pub fn implicit_submission(
    doc: &blitz_dom::BaseDocument,
) -> Option<(blitz_dom::NodeId, blitz_dom::NodeId)> {
    use blitz_dom::local_name;
    let focused = doc.get_node(doc.get_focussed_node_id()?)?;
    let field = focused.element_data()?;
    if field.name.local != local_name!("input") {
        return None;
    }
    let kind = field
        .attr(local_name!("type"))
        .unwrap_or("text")
        .to_ascii_lowercase();
    if !TEXT_FIELDS.contains(&kind.as_str()) {
        return None;
    }
    let mut at = focused.parent;
    let form = loop {
        let node = doc.get_node(at?)?;
        if node
            .element_data()
            .is_some_and(|e| e.name.local == local_name!("form"))
        {
            break node.id;
        }
        at = node.parent;
    };
    // The form's first send button, in document order.
    let mut stack: Vec<blitz_dom::NodeId> =
        doc.get_node(form)?.children.iter().rev().copied().collect();
    while let Some(id) = stack.pop() {
        let node = doc.get_node(id)?;
        if let Some(element) = node.element_data() {
            let kind = element
                .attr(local_name!("type"))
                .map(str::to_ascii_lowercase);
            let sends = if element.name.local == local_name!("button") {
                kind.as_deref().is_none_or(|k| k == "submit")
            } else {
                element.name.local == local_name!("input")
                    && matches!(kind.as_deref(), Some("submit" | "image"))
            };
            if sends {
                return element
                    .attr(local_name!("disabled"))
                    .is_none()
                    .then_some((form, id));
            }
        }
        stack.extend(node.children.iter().rev().copied());
    }
    None
}

#[cfg(target_arch = "wasm32")]
mod dom;
#[cfg(target_arch = "wasm32")]
mod web;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_open_web_addresses_only() {
        assert!(navigable("https://en.wikipedia.org/"));
        assert!(navigable("http://example.com"));
        assert!(!navigable("javascript:alert(1)"));
        assert!(!navigable(" JavaScript:alert(1)"));
        assert!(!navigable("file:///etc/passwd"));
        assert!(!navigable("data:text/html,hi"));
        assert!(fetchable("data:image/png;base64,AAAA"));
        assert!(!fetchable("ftp://example.com/x"));
    }

    #[test]
    fn the_bridge_hands_each_file_to_its_page_once() {
        struct Keep(Arc<Mutex<Vec<String>>>);
        impl NetHandler for Keep {
            fn bytes(self: Box<Self>, url: String, bytes: Bytes) {
                self.0
                    .lock()
                    .unwrap()
                    .push(format!("{url} {}", bytes.len()));
            }
        }
        let bridge = Bridge::default();
        let got = Arc::new(Mutex::new(Vec::new()));
        let url = url::Url::parse("https://example.com/a.css").unwrap();
        bridge.fetch(1, Request::get(url), Box::new(Keep(got.clone())));
        let asked = bridge.take_requests();
        assert_eq!(asked.len(), 1);
        assert!(bridge.take_requests().is_empty());
        bridge.provide(
            asked[0].id,
            "https://example.com/a.css".into(),
            vec![1, 2, 3],
        );
        bridge.provide(asked[0].id, "https://example.com/a.css".into(), vec![1]);
        assert_eq!(*got.lock().unwrap(), vec!["https://example.com/a.css 3"]);
        assert_eq!(bridge.waiting(), 0);
    }

    fn focused_on(html: &str, field: &str) -> blitz_html::HtmlDocument {
        let mut doc =
            blitz_html::HtmlDocument::from_html(html, blitz_dom::DocumentConfig::default());
        let id = doc.query_selector(field).unwrap().unwrap();
        doc.set_focus_to(id);
        doc
    }

    #[test]
    fn enter_in_a_sign_in_form_clicks_its_button() {
        let page = r#"<form action="/login" method="post">
            <input name="user"><input type="password" name="pass">
            <p><button type="button">Show</button><button id="go">Sign in</button></p>
            <input type="submit" value="Other"></form>"#;
        let doc = focused_on(page, "input[name=pass]");
        let (form, button) = implicit_submission(&doc).expect("a button sends it");
        assert_eq!(Some(form), doc.query_selector("form").unwrap());
        assert_eq!(Some(button), doc.query_selector("#go").unwrap());
        // Not from a checkbox, and not without a button.
        let doc = focused_on(
            r#"<form><input type="checkbox"><button>Go</button></form>"#,
            "input",
        );
        assert_eq!(implicit_submission(&doc), None);
        let doc = focused_on(r#"<form><input name="q"></form>"#, "input");
        assert_eq!(implicit_submission(&doc), None);
        let doc = focused_on(
            r#"<form><input name="q"><input type="submit" disabled></form>"#,
            "input",
        );
        assert_eq!(implicit_submission(&doc), None);
    }

    #[test]
    fn javascript_links_open_nothing() {
        let bridge = Bridge::default();
        let url = url::Url::parse("javascript:void(0)").unwrap();
        bridge.navigate_to(NavigationOptions::new(
            url,
            Some(String::from("text/html")),
            0,
        ));
        assert_eq!(bridge.take_navigation(), None);
    }
}
