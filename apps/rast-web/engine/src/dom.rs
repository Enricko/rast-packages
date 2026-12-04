//! The page's DOM for its scripts (`ui/page/`): Blitz's own nodes, reached
//! by their ids. The page runtime (JavaScript) keeps one object per node and
//! asks here for everything a node is: its tree, attributes, text, layout,
//! style and form state. There is no second DOM: what a script changes is
//! what Blitz lays out and paints.
//!
//! Events: in a page with scripts, Blitz's event driver records each DOM
//! event it dispatches ([`Recorder`]) with the target's chain; the runtime
//! takes them ([`Engine::take_events`]) and runs the page's listeners. Blitz
//! runs its default actions (typing, focus, links, checkboxes) as it
//! records; a link or form a listener cancels is dropped by the runtime
//! before the page leaves.

use blitz_dom::{
    Attribute, BaseDocument, CssomError, EventHandler, LocalName, Namespace, NodeData, NodeId,
    QualName, ScrollBehavior, ns,
};
use blitz_traits::events::{DomEvent, DomEventData, EventState, KeyState};
use wasm_bindgen::prelude::*;

use crate::web::Engine;

/// One DOM event Blitz dispatched, for the page's listeners.
pub(crate) struct Recorded {
    name: &'static str,
    /// The target first, then its element ancestors.
    chain: Vec<NodeId>,
    bubbles: bool,
    cancelable: bool,
    data: JsValue,
}

/// Records the events Blitz dispatches (see the module's notes).
pub(crate) struct Recorder<'a>(pub &'a mut Vec<Recorded>);

impl EventHandler for Recorder<'_> {
    fn handle_event(
        &mut self,
        chain: &[NodeId],
        event: &mut DomEvent,
        _doc: &mut dyn blitz_dom::Document,
        _state: &mut EventState,
    ) {
        self.0.push(Recorded {
            name: event.name(),
            chain: chain.to_vec(),
            bubbles: event.bubbles,
            cancelable: event.cancelable,
            data: event_data(&event.data),
        });
    }
}

fn set(object: &js_sys::Object, key: &str, value: JsValue) {
    let _ = js_sys::Reflect::set(object, &JsValue::from_str(key), &value);
}

/// What a listener reads from an event: pointer position and buttons, the
/// key, the field's new value.
fn event_data(data: &DomEventData) -> JsValue {
    let out = js_sys::Object::new();
    match data {
        DomEventData::PointerMove(p)
        | DomEventData::PointerDown(p)
        | DomEventData::PointerUp(p)
        | DomEventData::PointerCancel(p)
        | DomEventData::PointerEnter(p)
        | DomEventData::PointerLeave(p)
        | DomEventData::PointerOver(p)
        | DomEventData::PointerOut(p)
        | DomEventData::MouseMove(p)
        | DomEventData::MouseDown(p)
        | DomEventData::MouseUp(p)
        | DomEventData::MouseEnter(p)
        | DomEventData::MouseLeave(p)
        | DomEventData::MouseOver(p)
        | DomEventData::MouseOut(p)
        | DomEventData::Click(p)
        | DomEventData::ContextMenu(p)
        | DomEventData::DoubleClick(p)
        | DomEventData::TouchStart(p)
        | DomEventData::TouchMove(p)
        | DomEventData::TouchEnd(p)
        | DomEventData::TouchCancel(p) => {
            set(&out, "kind", "pointer".into());
            set(&out, "clientX", p.client_x().into());
            set(&out, "clientY", p.client_y().into());
            set(&out, "pageX", p.page_x().into());
            set(&out, "pageY", p.page_y().into());
            set(&out, "button", (p.button as u8).into());
            set(&out, "buttons", p.buttons.bits().into());
            set(&out, "mods", modifier_bits(p.mods).into());
            set(&out, "mouse", p.is_mouse().into());
        }
        DomEventData::KeyDown(k) | DomEventData::KeyUp(k) | DomEventData::KeyPress(k) => {
            set(&out, "kind", "key".into());
            set(&out, "key", k.key.to_string().into());
            set(&out, "code", k.code.to_string().into());
            set(&out, "mods", modifier_bits(k.modifiers).into());
            set(&out, "repeat", k.is_auto_repeating.into());
            set(&out, "location", (k.location as u8).into());
            set(&out, "down", (k.state == KeyState::Pressed).into());
        }
        DomEventData::Input(input) => {
            set(&out, "kind", "input".into());
            set(&out, "value", input.value.clone().into());
        }
        DomEventData::Wheel(w) => {
            set(&out, "kind", "wheel".into());
            let (dx, dy) = match w.delta {
                blitz_traits::events::BlitzWheelDelta::Pixels(x, y) => (-x, -y),
                blitz_traits::events::BlitzWheelDelta::Lines(x, y) => (-x * 40.0, -y * 40.0),
            };
            set(&out, "deltaX", dx.into());
            set(&out, "deltaY", dy.into());
            set(&out, "clientX", w.coords.client_x.into());
            set(&out, "clientY", w.coords.client_y.into());
            set(&out, "mods", modifier_bits(w.mods).into());
        }
        DomEventData::Scroll(s) => {
            set(&out, "kind", "scroll".into());
            set(&out, "scrollTop", s.scroll_top.into());
            set(&out, "scrollLeft", s.scroll_left.into());
        }
        _ => {}
    }
    out.into()
}

/// DOM-style modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8.
fn modifier_bits(mods: keyboard_types::Modifiers) -> u8 {
    use keyboard_types::Modifiers;
    let mut bits = 0;
    if mods.contains(Modifiers::ALT) {
        bits |= 1;
    }
    if mods.contains(Modifiers::CONTROL) {
        bits |= 2;
    }
    if mods.contains(Modifiers::META) {
        bits |= 4;
    }
    if mods.contains(Modifiers::SHIFT) {
        bits |= 8;
    }
    bits
}

/// Namespaces by number: 0 HTML, 1 SVG, 2 MathML.
fn namespace(ns_id: u8) -> Namespace {
    match ns_id {
        1 => ns!(svg),
        2 => ns!(mathml),
        _ => ns!(html),
    }
}

fn namespace_id(ns: &Namespace) -> u8 {
    if *ns == ns!(svg) {
        1
    } else if *ns == ns!(mathml) {
        2
    } else {
        0
    }
}

/// An attribute's name (no namespace; `xlink:href` keeps its prefix).
fn attr_name(name: &str) -> QualName {
    QualName::new(None, ns!(), LocalName::from(name))
}

fn qual_string(name: &QualName) -> String {
    match &name.prefix {
        Some(prefix) => format!("{prefix}:{}", name.local),
        None => name.local.to_string(),
    }
}

/// A node id from the runtime (ids travel as JavaScript numbers).
fn nid(id: f64) -> NodeId {
    NodeId::from_u64(id as u64)
}

/// A node id for the runtime; -1 stands for none.
fn num(id: NodeId) -> f64 {
    id.as_u64() as f64
}

/// A style sheet error, named as the DOM names it (`SyntaxError`, …).
fn cssom_error(error: CssomError) -> JsValue {
    JsValue::from_str(error.dom_exception_name())
}

/// A selector error, as the DOM throws it.
fn syntax_error(selector: &str) -> JsValue {
    JsValue::from_str(&format!("'{selector}' is not a valid selector"))
}

impl Engine {
    fn base(&self) -> Option<&BaseDocument> {
        self.doc.as_deref()
    }

    fn base_mut(&mut self) -> Option<&mut BaseDocument> {
        self.doc.as_deref_mut()
    }

    /// Runs style and layout when a script changed the page since they last
    /// ran, so what it reads next (sizes, places, computed styles) is current.
    pub(crate) fn fresh(&mut self) {
        if !self.stale {
            return;
        }
        self.stale = false;
        let now = self.now;
        if let Some(doc) = self.base_mut() {
            doc.resolve(now);
        }
    }

    fn node_ok(&self, id: f64) -> bool {
        self.base().is_some_and(|d| d.get_node(nid(id)).is_some())
    }

    /// Runs `f` with a mutator when node `id` exists.
    fn mutate<T>(
        &mut self,
        id: f64,
        f: impl FnOnce(&mut blitz_dom::DocumentMutator<'_>) -> T,
    ) -> Option<T> {
        if !self.node_ok(id) {
            return None;
        }
        let doc = self.base_mut()?;
        let mut mutator = doc.mutate();
        let out = f(&mut mutator);
        drop(mutator);
        self.stale = true;
        self.bridge.request_redraw_now();
        Some(out)
    }
}

#[wasm_bindgen]
impl Engine {
    // ------------------------------------------------------------ tree

    /// The document node.
    pub fn root(&self) -> f64 {
        self.base().map_or(-1.0, |d| num(d.root_node().id))
    }

    /// 1 element, 3 text, 8 comment, 9 document; 0 when gone.
    pub fn node_type(&self, id: f64) -> u8 {
        let Some(node) = self.base().and_then(|d| d.get_node(nid(id))) else {
            return 0;
        };
        match &node.data {
            NodeData::Element(_) | NodeData::AnonymousBlock(_) => 1,
            NodeData::Text(_) => 3,
            NodeData::Comment { .. } => 8,
            NodeData::Document(_) => 9,
        }
    }

    /// An element's local name (as written for SVG, lower case for HTML).
    pub fn local_name(&self, id: f64) -> String {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.element_data())
            .map(|e| e.name.local.to_string())
            .unwrap_or_default()
    }

    /// An element's namespace: 0 HTML, 1 SVG, 2 MathML.
    pub fn namespace(&self, id: f64) -> u8 {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.element_data())
            .map(|e| namespace_id(&e.name.ns))
            .unwrap_or(0)
    }

    /// The node's parent, or -1.
    pub fn parent(&self, id: f64) -> f64 {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.parent)
            .map_or(-1.0, num)
    }

    pub fn first_child(&self, id: f64) -> f64 {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.children.first().copied())
            .map_or(-1.0, num)
    }

    pub fn last_child(&self, id: f64) -> f64 {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.children.last().copied())
            .map_or(-1.0, num)
    }

    /// The node after (`step` 1) or before (-1) this one in its parent.
    pub fn sibling(&self, id: f64, step: i32) -> f64 {
        let Some(doc) = self.base() else { return -1.0 };
        let me = nid(id);
        let Some(parent) = doc.get_node(me).and_then(|n| n.parent) else {
            return -1.0;
        };
        let Some(siblings) = doc.get_node(parent).map(|p| &p.children) else {
            return -1.0;
        };
        let Some(at) = siblings.iter().position(|c| *c == me) else {
            return -1.0;
        };
        let next = at as i64 + step as i64;
        if next < 0 {
            return -1.0;
        }
        siblings.get(next as usize).copied().map_or(-1.0, num)
    }

    /// Whether the node is in the document (not detached).
    pub fn connected(&self, id: f64) -> bool {
        let Some(doc) = self.base() else { return false };
        let root = doc.root_node().id;
        let mut at = Some(nid(id));
        while let Some(node) = at {
            if node == root {
                return true;
            }
            at = doc.get_node(node).and_then(|n| n.parent);
        }
        false
    }

    pub fn children(&self, id: f64) -> Vec<f64> {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .map(|n| n.children.iter().map(|c| num(*c)).collect())
            .unwrap_or_default()
    }

    /// A text or comment node's text; an element's `textContent`.
    pub fn text(&self, id: f64) -> String {
        let Some(node) = self.base().and_then(|d| d.get_node(nid(id))) else {
            return String::new();
        };
        match &node.data {
            NodeData::Text(text) => text.content.clone(),
            NodeData::Comment { contents } => contents.clone(),
            _ => node.text_content(),
        }
    }

    /// Sets a text or comment node's text.
    pub fn set_data(&mut self, id: f64, text: &str) {
        self.mutate(id, |m| m.set_node_text(nid(id), text));
    }

    pub fn create_element(&mut self, ns_id: u8, name: &str) -> f64 {
        let Some(doc) = self.base_mut() else {
            return -1.0;
        };
        let local = if ns_id == 0 {
            LocalName::from(name.to_ascii_lowercase())
        } else {
            LocalName::from(name)
        };
        let mut m = doc.mutate();
        let id = m.create_element(QualName::new(None, namespace(ns_id), local), Vec::new());
        drop(m);
        self.stale = true;
        num(id)
    }

    pub fn create_text(&mut self, text: &str) -> f64 {
        let Some(doc) = self.base_mut() else {
            return -1.0;
        };
        let mut m = doc.mutate();
        let id = m.create_text_node(text);
        drop(m);
        num(id)
    }

    pub fn create_comment(&mut self, text: &str) -> f64 {
        let Some(doc) = self.base_mut() else {
            return -1.0;
        };
        let mut m = doc.mutate();
        let id = m.create_comment_node(text);
        drop(m);
        num(id)
    }

    /// Moves `child` to the end of `parent`'s children.
    pub fn append(&mut self, parent: f64, child: f64) {
        if !self.node_ok(child) {
            return;
        }
        self.mutate(parent, |m| {
            if m.node_has_parent(nid(child)) {
                m.remove_node(nid(child));
            }
            m.append_children(nid(parent), &[nid(child)]);
        });
    }

    /// Moves `child` before `anchor` (one of `parent`'s children).
    pub fn insert_before(&mut self, parent: f64, child: f64, anchor: f64) {
        if !self.node_ok(child) || !self.node_ok(anchor) || child == anchor {
            return;
        }
        if self.parent(anchor) != parent {
            return self.append(parent, child);
        }
        self.mutate(parent, |m| {
            if m.node_has_parent(nid(child)) {
                m.remove_node(nid(child));
            }
            m.insert_nodes_before(nid(anchor), &[nid(child)]);
        });
    }

    /// Takes a node out of its parent (it lives on, detached).
    pub fn detach(&mut self, id: f64) {
        if self.parent(id) < 0.0 {
            return;
        }
        self.mutate(id, |m| m.remove_node(nid(id)));
    }

    /// A copy of a node (with its descendants when `deep`), detached.
    pub fn clone_node(&mut self, id: f64, deep: bool) -> f64 {
        if !self.node_ok(id) {
            return -1.0;
        }
        if deep {
            return self
                .mutate(id, |m| num(m.deep_clone_node(nid(id))))
                .unwrap_or(-1.0);
        }
        match self.node_type(id) {
            1 => {
                let Some(element) = self
                    .base()
                    .and_then(|d| d.get_node(nid(id)))
                    .and_then(|n| n.element_data())
                else {
                    return -1.0;
                };
                let name = element.name.clone();
                let attrs: Vec<Attribute> = element.attrs().to_vec();
                let doc = self.base_mut().expect("checked");
                let mut m = doc.mutate();
                num(m.create_element(name, attrs))
            }
            3 => {
                let text = self.text(id);
                self.create_text(&text)
            }
            8 => {
                let text = self.text(id);
                self.create_comment(&text)
            }
            _ => -1.0,
        }
    }

    /// A `<template>`'s contents (a detached node holding them).
    pub fn template_content(&mut self, id: f64) -> f64 {
        self.mutate(id, |m| num(m.template_contents(nid(id))))
            .unwrap_or(-1.0)
    }

    // ------------------------------------------------------------ attributes

    pub fn attr(&self, id: f64, name: &str) -> Option<String> {
        let element = self
            .base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.element_data())?;
        element
            .attrs()
            .iter()
            .find(|a| qual_string(&a.name) == name)
            .map(|a| a.value.clone())
    }

    /// `[name, value, name, value, …]`.
    pub fn attrs(&self, id: f64) -> js_sys::Array {
        let out = js_sys::Array::new();
        if let Some(element) = self
            .base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.element_data())
        {
            for a in element.attrs() {
                out.push(&JsValue::from(qual_string(&a.name)));
                out.push(&JsValue::from(a.value.as_str()));
            }
        }
        out
    }

    pub fn set_attr(&mut self, id: f64, name: &str, value: &str) {
        if self.node_type(id) != 1 {
            return;
        }
        let name = attr_name(name);
        self.mutate(id, |m| m.set_attribute(nid(id), name, value));
    }

    pub fn remove_attr(&mut self, id: f64, name: &str) {
        if self.attr(id, name).is_none() {
            return;
        }
        let name = attr_name(name);
        self.mutate(id, |m| m.clear_attribute(nid(id), name));
    }

    /// One property of the element's `style` attribute.
    pub fn set_style(&mut self, id: f64, property: &str, value: &str) {
        if self.node_type(id) != 1 {
            return;
        }
        self.mutate(id, |m| m.set_style_property(nid(id), property, value));
    }

    pub fn remove_style(&mut self, id: f64, property: &str) {
        if self.node_type(id) != 1 {
            return;
        }
        self.mutate(id, |m| m.remove_style_property(nid(id), property));
    }

    /// The `style` attribute with `property` set (`value` empty: removed),
    /// as CSS text, for `element.style`.
    pub fn style_with(&self, style: &str, property: &str, value: &str, important: bool) -> String {
        let Some(doc) = self.base() else {
            return style.to_string();
        };
        if value.is_empty() {
            doc.style_attr_remove_property(style, property)
                .map_or_else(|| style.to_string(), |(css, _)| css)
        } else {
            // An invalid value leaves the style as it was (CSSOM).
            doc.style_attr_set_property(style, property, value, important)
                .unwrap_or_else(|| style.to_string())
        }
    }

    /// One property's value in CSS text (`element.style.getPropertyValue`).
    pub fn style_get(&self, style: &str, property: &str) -> String {
        self.base()
            .map(|d| d.style_attr_get_property(style, property))
            .unwrap_or_default()
    }

    /// CSS text as the browser writes it back (`element.style.cssText`).
    pub fn style_text(&self, style: &str) -> String {
        self.base()
            .map(|d| d.style_attr_serialize(style))
            .unwrap_or_default()
    }

    /// `getComputedStyle(element)[property]`.
    pub fn computed(&mut self, id: f64, property: &str) -> String {
        if !self.node_ok(id) {
            return String::new();
        }
        self.fresh();
        self.base()
            .map(|d| d.resolved_style_value(nid(id), property))
            .unwrap_or_default()
    }

    /// `CSS.supports(property, value)`, or a condition with `value` empty.
    pub fn supports(&self, property: &str, value: &str) -> bool {
        let Some(doc) = self.base() else { return false };
        if value.is_empty() {
            doc.css_supports_condition(property)
        } else {
            doc.css_declaration_is_valid(property, value)
        }
    }

    // ------------------------------------------------------------ html

    pub fn outer_html(&self, id: f64) -> String {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .map(|n| n.outer_html())
            .unwrap_or_default()
    }

    pub fn inner_html(&self, id: f64) -> String {
        let Some(doc) = self.base() else {
            return String::new();
        };
        let Some(node) = doc.get_node(nid(id)) else {
            return String::new();
        };
        let mut out = String::new();
        for child in &node.children {
            if let Some(child) = doc.get_node(*child) {
                child.write_outer_html(&mut out);
            }
        }
        out
    }

    /// Replaces an element's children with parsed HTML. The old children
    /// live on, detached (the page's scripts may still hold them).
    pub fn set_inner_html(&mut self, id: f64, html: &str) {
        if self.node_type(id) != 1 {
            return;
        }
        let old: Vec<NodeId> = self
            .base()
            .and_then(|d| d.get_node(nid(id)))
            .map(|n| n.children.iter().copied().collect())
            .unwrap_or_default();
        self.mutate(id, |m| {
            for child in old {
                m.remove_node(child);
            }
            m.set_inner_html(nid(id), html);
        });
    }

    // ------------------------------------------------------------ selectors

    /// The first element under `scope` (-1: the whole document) matching
    /// `selector`, or -1.
    pub fn query(&self, scope: f64, selector: &str) -> Result<f64, JsValue> {
        let Some(doc) = self.base() else {
            return Ok(-1.0);
        };
        let found = if scope < 0.0 {
            doc.query_selector(selector)
        } else if doc.get_node(nid(scope)).is_none() {
            return Ok(-1.0);
        } else {
            doc.query_selector_in(nid(scope), selector)
        };
        found
            .map(|n| n.map_or(-1.0, num))
            .map_err(|_| syntax_error(selector))
    }

    pub fn query_all(&self, scope: f64, selector: &str) -> Result<Vec<f64>, JsValue> {
        let Some(doc) = self.base() else {
            return Ok(Vec::new());
        };
        let found = if scope < 0.0 {
            doc.query_selector_all(selector)
        } else if doc.get_node(nid(scope)).is_none() {
            return Ok(Vec::new());
        } else {
            doc.query_selector_all_in(nid(scope), selector)
        };
        found
            .map(|ids| ids.iter().map(|id| num(*id)).collect())
            .map_err(|_| syntax_error(selector))
    }

    pub fn matches(&self, id: f64, selector: &str) -> Result<bool, JsValue> {
        let Some(doc) = self.base() else {
            return Ok(false);
        };
        if doc.get_node(nid(id)).is_none() {
            return Ok(false);
        }
        doc.matches_selector(nid(id), selector)
            .map_err(|_| syntax_error(selector))
    }

    pub fn closest(&self, id: f64, selector: &str) -> Result<f64, JsValue> {
        let Some(doc) = self.base() else {
            return Ok(-1.0);
        };
        if doc.get_node(nid(id)).is_none() {
            return Ok(-1.0);
        }
        doc.closest(nid(id), selector)
            .map(|n| n.map_or(-1.0, num))
            .map_err(|_| syntax_error(selector))
    }

    /// The element with this `id` in the document, or -1.
    pub fn by_id(&self, id: &str) -> f64 {
        self.base()
            .and_then(|d| d.get_element_by_id(id))
            .map_or(-1.0, num)
    }

    // ------------------------------------------------------------ layout

    /// `getBoundingClientRect()`: `[x, y, width, height]`.
    pub fn rect(&mut self, id: f64) -> Vec<f64> {
        if !self.node_ok(id) {
            return vec![0.0; 4];
        }
        self.fresh();
        self.base()
            .and_then(|d| d.get_client_bounding_rect(nid(id)))
            .map(|r| vec![r.x, r.y, r.width, r.height])
            .unwrap_or_else(|| vec![0.0; 4])
    }

    /// `offsetLeft`, `offsetTop`, `offsetWidth`, `offsetHeight`.
    pub fn offset(&mut self, id: f64) -> Vec<f64> {
        if !self.node_ok(id) {
            return vec![0.0; 4];
        }
        self.fresh();
        self.base()
            .and_then(|d| d.offset_rect(nid(id)))
            .map(|r| vec![r.x, r.y, r.width, r.height])
            .unwrap_or_else(|| vec![0.0; 4])
    }

    /// `offsetParent`, or -1.
    pub fn offset_parent(&mut self, id: f64) -> f64 {
        self.fresh();
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.offset_parent())
            .map_or(-1.0, |p| num(p.id))
    }

    /// `[clientWidth, clientHeight, scrollWidth, scrollHeight, scrollLeft,
    /// scrollTop]`.
    pub fn boxes(&mut self, id: f64) -> Vec<f64> {
        self.fresh();
        let Some(node) = self.base().and_then(|d| d.get_node(nid(id))) else {
            return vec![0.0; 6];
        };
        let scroll = node.scroll_offset();
        vec![
            node.client_width() as f64,
            node.client_height() as f64,
            node.scroll_width() as f64,
            node.scroll_height() as f64,
            scroll.x,
            scroll.y,
        ]
    }

    /// Scrolls an element to `(x, y)` (`scrollTop = …`, `scrollTo`).
    pub fn scroll_node(&mut self, id: f64, x: f64, y: f64, smooth: bool) {
        self.fresh();
        let behavior = if smooth {
            ScrollBehavior::Smooth
        } else {
            ScrollBehavior::Instant
        };
        if let Some(doc) = self.base_mut()
            && doc.get_node(nid(id)).is_some()
        {
            doc.scroll_to(nid(id), x, y, behavior);
        }
        self.bridge.request_redraw_now();
    }

    /// `element.scrollIntoView()` (its top at the top of the page).
    pub fn scroll_into_view(&mut self, id: f64) {
        let rect = self.rect(id);
        if let Some(doc) = self.base_mut() {
            doc.scroll_viewport_by(0.0, -rect[1]);
        }
        self.bridge.request_redraw_now();
    }

    /// `window.scrollX`.
    pub fn scroll_x(&self) -> f64 {
        self.base().map_or(0.0, |d| d.viewport_scroll().x)
    }

    /// Scrolls the page to `(x, y)` (`window.scrollTo`).
    pub fn scroll_page(&mut self, x: f64, y: f64) {
        if let Some(doc) = self.base_mut() {
            let now = doc.viewport_scroll();
            doc.scroll_viewport_by(now.x - x, now.y - y);
        }
        self.bridge.request_redraw_now();
    }

    /// The element at a point of the page's window, or -1.
    pub fn element_at(&mut self, x: f32, y: f32) -> f64 {
        self.fresh();
        self.base()
            .and_then(|d| d.element_from_point(x, y))
            .map_or(-1.0, num)
    }

    // ------------------------------------------------------------ forms

    /// A text field's text (`input.value`), when the element is one.
    pub fn value(&self, id: f64) -> Option<String> {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.element_data())
            .and_then(|e| e.text_input_data())
            .map(|t| t.editor.text().to_string())
    }

    /// Whether a checkbox or radio button is checked, when it is one.
    pub fn checked(&self, id: f64) -> Option<bool> {
        self.base()
            .and_then(|d| d.get_node(nid(id)))
            .and_then(|n| n.element_data())
            .and_then(|e| e.checkbox_input_checked())
    }

    /// Checks or unchecks a checkbox or radio button.
    pub fn set_checked(&mut self, id: f64, checked: bool) {
        if checked {
            self.set_attr(id, "checked", "");
        } else {
            self.remove_attr(id, "checked");
            // Unchecking an element that keeps no attribute any more.
            if self.checked(id) == Some(true) {
                self.set_attr(id, "checked", "false");
                self.remove_attr(id, "checked");
            }
        }
    }

    /// Sends a form (`form.submit()`, a send button) as Blitz does.
    pub fn submit(&mut self, form: f64, submitter: f64) {
        if let Some(doc) = self.base()
            && doc.get_node(nid(form)).is_some()
        {
            let submitter = if self.node_ok(submitter) {
                submitter
            } else {
                form
            };
            doc.submit_form(nid(form), nid(submitter));
        }
    }

    /// The form Enter would send from the focused field, with its default
    /// button: `[form, button]` (empty when none).
    pub fn implicit_submit(&self) -> Vec<f64> {
        self.base()
            .and_then(crate::implicit_submission)
            .map(|(form, button)| vec![num(form), num(button)])
            .unwrap_or_default()
    }

    // ------------------------------------------------------------ focus

    pub fn focus(&mut self, id: f64) -> bool {
        let Some(doc) = self.base_mut() else {
            return false;
        };
        let moved = doc.get_node(nid(id)).is_some() && doc.set_focus_to(nid(id));
        self.bridge.request_redraw_now();
        moved
    }

    pub fn blur(&mut self) {
        if let Some(doc) = self.base_mut() {
            doc.clear_focus();
        }
        self.bridge.request_redraw_now();
    }

    /// The focused element, or -1.
    pub fn focused(&self) -> f64 {
        self.base()
            .and_then(|d| d.get_focussed_node_id())
            .map_or(-1.0, num)
    }

    // ------------------------------------------------------------ style sheets

    /// Whether a `<style>` or `<link>` element has a style sheet.
    pub fn sheet_exists(&self, owner: f64) -> bool {
        if !self.node_ok(owner) {
            return false;
        }
        self.base()
            .is_some_and(|d| d.node_has_stylesheet(nid(owner)))
    }

    /// The number of rules in the list at `path` (`[]`: the sheet's own).
    pub fn sheet_rule_count(&self, owner: f64, path: Vec<u32>) -> f64 {
        if !self.node_ok(owner) {
            return -1.0;
        }
        let path: Vec<usize> = path.iter().map(|i| *i as usize).collect();
        self.base()
            .and_then(|d| d.stylesheet_rule_count(nid(owner), &path))
            .map_or(-1.0, |n| n as f64)
    }

    /// The rule at `path`: `{interface, type, cssText, hasRules, hasStyle,
    /// attrs: [[name, value], …]}`, or null.
    pub fn sheet_rule(&self, owner: f64, path: Vec<u32>) -> JsValue {
        let path: Vec<usize> = path.iter().map(|i| *i as usize).collect();
        let Some(info) = self
            .base()
            .and_then(|d| d.stylesheet_rule_info(nid(owner), &path))
        else {
            return JsValue::NULL;
        };
        let out = js_sys::Object::new();
        set(&out, "interface", info.interface.into());
        set(&out, "type", info.rule_type.into());
        set(&out, "cssText", info.css_text.into());
        set(&out, "hasRules", info.has_child_rules.into());
        set(&out, "hasStyle", info.has_style.into());
        let attrs = js_sys::Array::new();
        for (name, value) in info.attributes {
            let pair = js_sys::Array::new();
            pair.push(&JsValue::from(name));
            pair.push(&JsValue::from(value));
            attrs.push(&pair);
        }
        set(&out, "attrs", attrs.into());
        out.into()
    }

    /// `insertRule`: the new rule's index.
    pub fn sheet_insert(
        &mut self,
        owner: f64,
        path: Vec<u32>,
        rule: &str,
        index: u32,
    ) -> Result<u32, JsValue> {
        let path: Vec<usize> = path.iter().map(|i| *i as usize).collect();
        let doc = self
            .base_mut()
            .ok_or_else(|| cssom_error(CssomError::NotFound))?;
        let at = doc
            .stylesheet_insert_rule(nid(owner), &path, rule, index as usize)
            .map_err(cssom_error)?;
        self.bridge.request_redraw_now();
        Ok(at as u32)
    }

    /// `deleteRule`.
    pub fn sheet_delete(&mut self, owner: f64, path: Vec<u32>, index: u32) -> Result<(), JsValue> {
        let path: Vec<usize> = path.iter().map(|i| *i as usize).collect();
        let doc = self
            .base_mut()
            .ok_or_else(|| cssom_error(CssomError::NotFound))?;
        doc.stylesheet_delete_rule(nid(owner), &path, index as usize)
            .map_err(cssom_error)?;
        self.bridge.request_redraw_now();
        Ok(())
    }

    /// A rule's declarations as CSS text (`rule.style.cssText`).
    pub fn sheet_style_text(&self, owner: f64, path: Vec<u32>) -> String {
        let path: Vec<usize> = path.iter().map(|i| *i as usize).collect();
        self.base()
            .and_then(|d| d.stylesheet_rule_style_css_text(nid(owner), &path))
            .unwrap_or_default()
    }

    /// One property of a rule's declarations.
    pub fn sheet_style_get(&self, owner: f64, path: Vec<u32>, property: &str) -> String {
        let path: Vec<usize> = path.iter().map(|i| *i as usize).collect();
        self.base()
            .and_then(|d| d.stylesheet_rule_style_get_property(nid(owner), &path, property))
            .map(|(value, _)| value)
            .unwrap_or_default()
    }

    /// Sets (an empty value: removes) one property of a rule's declarations.
    pub fn sheet_style_set(
        &mut self,
        owner: f64,
        path: Vec<u32>,
        property: &str,
        value: &str,
        important: bool,
    ) {
        let path: Vec<usize> = path.iter().map(|i| *i as usize).collect();
        if let Some(doc) = self.base_mut() {
            let _ = doc.stylesheet_rule_style_set_property(
                nid(owner),
                &path,
                property,
                value,
                important,
            );
        }
        self.bridge.request_redraw_now();
    }

    /// Turns a sheet off or on (`sheet.disabled`).
    pub fn sheet_disable(&mut self, owner: f64, disabled: bool) {
        if let Some(doc) = self.base_mut() {
            doc.set_stylesheet_disabled(nid(owner), disabled);
        }
        self.bridge.request_redraw_now();
    }

    // ------------------------------------------------------------ events

    /// The DOM events Blitz dispatched since the last call:
    /// `[{type, chain, bubbles, cancelable, data}, …]`.
    pub fn take_events(&mut self) -> js_sys::Array {
        let out = js_sys::Array::new();
        for event in self.events.drain(..) {
            let item = js_sys::Object::new();
            set(&item, "type", event.name.into());
            let chain: Vec<f64> = event.chain.iter().map(|id| num(*id)).collect();
            set(
                &item,
                "chain",
                js_sys::Float64Array::from(&chain[..]).into(),
            );
            set(&item, "bubbles", event.bubbles.into());
            set(&item, "cancelable", event.cancelable.into());
            set(&item, "data", event.data);
            out.push(&item);
        }
        out
    }

    /// Forgets the page the last input asked to open (a listener cancelled
    /// it).
    pub fn drop_navigation(&self) {
        let _ = self.bridge.take_navigation();
    }
}
