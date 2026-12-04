//! The engine as the worker sees it (wasm-bindgen).

use std::str::FromStr;
use std::sync::Arc;

use anyrender::{AntiAliasing, PaintScene as _, render_to_buffer};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use atomic_refcell::AtomicRefCell;
use blitz_dom::{
    Document as _, DocumentConfig, FontContext, decode_font_bytes, local_name, util::Color,
};
use blitz_html::HtmlDocument;
use blitz_paint::paint_scene;
use blitz_traits::SmolStr;
use blitz_traits::events::{
    BlitzImeEvent, BlitzKeyEvent, BlitzPointerEvent, BlitzPointerId, BlitzWheelDelta,
    BlitzWheelEvent, BlitzWheelPhase, BlitzWheelSource, KeyState, MouseEventButton,
    MouseEventButtons, PointerCoords, PointerDetails, UiEvent,
};
use blitz_traits::shell::{ColorScheme, Viewport};
use keyboard_types::{Code, Key, Location, Modifiers, NamedKey};
use parley::fontique::{Blob, Collection, CollectionOptions, GenericFamily, SourceCache};
use peniko::Fill;
use peniko::kurbo::Rect;
use wasm_bindgen::prelude::*;

use crate::{Bridge, cursor_css};

/// A font and the generic family it stands for.
struct Font {
    bytes: Arc<Vec<u8>>,
    generic: GenericFamily,
}

#[wasm_bindgen]
pub struct Engine {
    pub(crate) doc: Option<HtmlDocument>,
    pub(crate) bridge: Bridge,
    fonts: Vec<Font>,
    /// CSS pixels and the device's pixel ratio.
    width: u32,
    height: u32,
    scale: f64,
    buttons: MouseEventButtons,
    pointer: (f32, f32),
    /// The page runs its scripts: events are recorded for them.
    scripted: bool,
    pub(crate) events: Vec<crate::dom::Recorded>,
    /// A script changed the page since layout last ran (layout reads run it).
    pub(crate) stale: bool,
    /// The last frame's time, in seconds (for animations).
    pub(crate) now: f64,
}

#[wasm_bindgen]
impl Engine {
    #[wasm_bindgen(constructor)]
    pub fn new(width: u32, height: u32, scale: f64) -> Engine {
        console_error_panic_hook::set_once();
        Engine {
            doc: None,
            bridge: Bridge::default(),
            fonts: Vec::new(),
            width: width.max(1),
            height: height.max(1),
            scale: scale.clamp(0.5, 4.0),
            buttons: MouseEventButtons::None,
            pointer: (0.0, 0.0),
            scripted: false,
            events: Vec::new(),
            stale: false,
            now: 0.0,
        }
    }

    /// A font for pages (`sans`, `serif` or `mono`), before `load`.
    pub fn add_font(&mut self, bytes: Vec<u8>, generic: &str) {
        let generic = match generic {
            "serif" => GenericFamily::Serif,
            "mono" => GenericFamily::Monospace,
            _ => GenericFamily::SansSerif,
        };
        let bytes = Arc::new(decode_font_bytes(&bytes).into_owned());
        self.fonts.push(Font { bytes, generic });
    }

    /// Shows a page: its HTML and the address it came from. `scripted`:
    /// the page's scripts run (its events are recorded for them, and
    /// `innerHTML` parses).
    pub fn load(&mut self, html: &str, url: &str, scripted: bool) {
        self.bridge.reset();
        self.events.clear();
        self.scripted = scripted;
        let bridge = Arc::new(self.bridge.clone());
        self.doc = Some(HtmlDocument::from_html(
            html,
            DocumentConfig {
                base_url: Some(url.to_string()),
                net_provider: Some(bridge.clone() as _),
                navigation_provider: Some(bridge.clone() as _),
                shell_provider: Some(bridge as _),
                html_parser_provider: Some(Arc::new(blitz_html::HtmlProvider) as _),
                viewport: Some(self.viewport()),
                font_ctx: Some(self.font_context()),
                ..Default::default()
            },
        ));
        self.bridge.request_redraw_now();
    }

    pub fn resize(&mut self, width: u32, height: u32, scale: f64) {
        self.width = width.max(1);
        self.height = height.max(1);
        self.scale = scale.clamp(0.5, 4.0);
        let viewport = self.viewport();
        if let Some(doc) = &mut self.doc {
            doc.inner_mut().set_viewport(viewport);
        }
        self.bridge.request_redraw_now();
    }

    /// Files the page waits for: `[[id, url], …]`.
    pub fn requests(&self) -> js_sys::Array {
        let out = js_sys::Array::new();
        for fetch in self.bridge.take_requests() {
            let pair = js_sys::Array::new();
            pair.push(&JsValue::from(fetch.id));
            pair.push(&JsValue::from(fetch.url));
            out.push(&pair);
        }
        out
    }

    pub fn provide(&mut self, id: u32, url: String, bytes: Vec<u8>) {
        self.bridge.provide(id, url, bytes);
    }

    pub fn fail(&mut self, id: u32, url: String, why: String) {
        self.bridge.fail(id, url, why);
    }

    /// The files still on their way.
    pub fn waiting(&self) -> u32 {
        self.bridge.waiting() as u32
    }

    /// A link or form's page to open next: `{url, method, form: [[k, v]]}`.
    pub fn navigation(&self) -> JsValue {
        let Some(nav) = self.bridge.take_navigation() else {
            return JsValue::NULL;
        };
        let out = js_sys::Object::new();
        let form = js_sys::Array::new();
        for (key, value) in nav.form {
            let pair = js_sys::Array::new();
            pair.push(&JsValue::from(key));
            pair.push(&JsValue::from(value));
            form.push(&pair);
        }
        let _ = js_sys::Reflect::set(&out, &"url".into(), &nav.url.into());
        let _ = js_sys::Reflect::set(&out, &"method".into(), &nav.method.into());
        let _ = js_sys::Reflect::set(&out, &"form".into(), &form);
        out.into()
    }

    /// Runs what events and arrived files started (styles, layout); true when
    /// the page should be painted again.
    pub fn update(&mut self, now_ms: f64) -> bool {
        self.now = now_ms / 1000.0;
        self.stale = false;
        let Some(doc) = &mut self.doc else {
            return false;
        };
        if !self.scripted {
            doc.poll(None);
            doc.resolve_and_settle(now_ms / 1000.0, None);
            return self.bridge.take_redraw();
        }
        // Blitz's own settling, with the events it queues recorded for the
        // page's listeners.
        let events = &mut self.events;
        for _ in 0..4 {
            let mut inner = doc.inner_mut();
            if inner.has_pending_events() {
                blitz_dom::EventDriver::new(&mut *inner, crate::dom::Recorder(events))
                    .flush_pending_events();
            }
            inner.resolve(now_ms / 1000.0);
            if !inner.has_pending_events() {
                break;
            }
        }
        self.bridge.take_redraw()
    }

    /// Whether the page moves by itself: scroll bars fading out, smooth
    /// scrolling, CSS transitions and animations.
    pub fn animating(&self) -> bool {
        self.doc.as_ref().is_some_and(|doc| doc.is_animating())
    }

    /// The page's pixels (RGBA, the viewport times the pixel ratio).
    pub fn paint(&mut self) -> Vec<u8> {
        let w = self.device_width();
        let h = self.device_height();
        let scale = self.scale;
        let Some(doc) = &mut self.doc else {
            return vec![255; (w * h * 4) as usize];
        };
        let mut inner = doc.inner_mut();
        render_to_buffer::<VelloCpuImageRenderer, _>(
            |scene| {
                scene.fill(
                    Fill::NonZero,
                    Default::default(),
                    Color::WHITE,
                    Default::default(),
                    &Rect::new(0.0, 0.0, w as f64, h as f64),
                    AntiAliasing::Enabled,
                );
                paint_scene(scene, &mut inner, scale, w, h, 0, 0);
            },
            w,
            h,
        )
    }

    pub fn device_width(&self) -> u32 {
        (self.width as f64 * self.scale).round() as u32
    }

    pub fn device_height(&self) -> u32 {
        (self.height as f64 * self.scale).round() as u32
    }

    /// A pointer event: kind 0 move, 1 down, 2 up, 3 left the page.
    pub fn pointer(&mut self, kind: u8, x: f32, y: f32, button: u8, mods: u8) {
        self.pointer = (x, y);
        let button = match button {
            1 => MouseEventButton::Auxiliary,
            2 => MouseEventButton::Secondary,
            3 => MouseEventButton::Fourth,
            4 => MouseEventButton::Fifth,
            _ => MouseEventButton::Main,
        };
        match kind {
            1 => self.buttons |= button.into(),
            2 => self.buttons &= !MouseEventButtons::from(button),
            _ => {}
        }
        let event = BlitzPointerEvent {
            id: BlitzPointerId::MOUSE,
            is_primary: true,
            coords: self.coords(x, y),
            button,
            buttons: self.buttons,
            mods: modifiers(mods),
            details: PointerDetails::default(),
            element: Default::default(),
            active_pointers: Arc::new(AtomicRefCell::new(Vec::new())),
        };
        let event = match kind {
            1 => UiEvent::PointerDown(event),
            2 => UiEvent::PointerUp(event),
            3 => UiEvent::PointerLeave(event),
            _ => UiEvent::PointerMove(event),
        };
        self.send(event);
    }

    /// A wheel turn in CSS pixels (DOM signs: positive scrolls down).
    pub fn wheel(&mut self, dx: f64, dy: f64, mods: u8) {
        let (x, y) = self.pointer;
        let event = BlitzWheelEvent {
            delta: BlitzWheelDelta::Pixels(-dx, -dy),
            phase: BlitzWheelPhase::Moved,
            source: BlitzWheelSource::Wheel,
            coords: self.coords(x, y),
            buttons: self.buttons,
            mods: modifiers(mods),
            element: Default::default(),
        };
        self.send(UiEvent::Wheel(event));
    }

    /// A key, as the DOM names it (`key`, `code`).
    #[allow(clippy::too_many_arguments)]
    pub fn key(
        &mut self,
        down: bool,
        key: &str,
        code: &str,
        mods: u8,
        repeat: bool,
        location: u8,
        text: Option<String>,
    ) {
        let event = BlitzKeyEvent {
            key: Key::from_str(key).unwrap_or(Key::Named(NamedKey::Unidentified)),
            code: Code::from_str(code).unwrap_or(Code::Unidentified),
            modifiers: modifiers(mods),
            location: match location {
                1 => Location::Left,
                2 => Location::Right,
                3 => Location::Numpad,
                _ => Location::Standard,
            },
            is_auto_repeating: repeat,
            is_composing: false,
            state: if down {
                KeyState::Pressed
            } else {
                KeyState::Released
            },
            text: text.map(SmolStr::from),
        };
        // Enter sends the focused field's form with its default button
        // (with scripts, after the page's listeners: `implicit_submit`).
        if down
            && !self.scripted
            && !repeat
            && event.key == Key::Named(NamedKey::Enter)
            && mods & 0b0111 == 0
            && let Some(doc) = self.doc.as_ref()
            && let Some((form, button)) = crate::implicit_submission(doc)
        {
            doc.submit_form(form, button);
            return;
        }
        self.send(if down {
            UiEvent::KeyDown(event)
        } else {
            UiEvent::KeyUp(event)
        });
    }

    /// Text typed with an input method (other languages, phones).
    pub fn commit_text(&mut self, text: String) {
        self.send(UiEvent::Ime(BlitzImeEvent::Commit(text)));
    }

    pub fn paste(&mut self, text: String) {
        self.send(UiEvent::Paste(text));
    }

    /// The cursor for the canvas (a CSS name).
    pub fn cursor(&self) -> String {
        cursor_css(self.bridge.cursor()).to_string()
    }

    /// Text the page copied (Ctrl+C), once.
    pub fn clipboard(&self) -> Option<String> {
        self.bridge.take_clipboard()
    }

    pub fn title(&self) -> String {
        let Some(doc) = &self.doc else {
            return String::new();
        };
        doc.find_title_node()
            .map(|node| {
                node.text_content()
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default()
    }

    /// The address of the link under the pointer, if any.
    pub fn hover_link(&self) -> Option<String> {
        let doc = self.doc.as_ref()?;
        let mut id = doc.get_hover_node_id();
        while let Some(node_id) = id {
            let node = doc.get_node(node_id)?;
            if let Some(element) = node.element_data()
                && element.name.local == local_name!("a")
                && let Some(href) = element.attr(local_name!("href"))
            {
                return doc.base_url().join(href).ok().map(|u| u.to_string());
            }
            id = node.parent;
        }
        None
    }

    pub fn scroll_y(&self) -> f64 {
        self.doc.as_ref().map_or(0.0, |doc| doc.viewport_scroll().y)
    }

    /// Scrolls to `y` CSS pixels from the top (Back keeps the place).
    pub fn scroll_to(&mut self, y: f64) {
        if let Some(doc) = &mut self.doc {
            let now = doc.viewport_scroll().y;
            doc.scroll_viewport_by(0.0, now - y);
        }
        self.bridge.request_redraw_now();
    }

    /// Scrolls by `dy` CSS pixels (keys, the scroll bar).
    pub fn scroll_by(&mut self, dy: f64) {
        if let Some(doc) = &mut self.doc {
            doc.scroll_viewport_by(0.0, -dy);
        }
        self.bridge.request_redraw_now();
    }

    pub fn content_height(&self) -> f64 {
        self.doc
            .as_ref()
            .map_or(0.0, |doc| doc.root_element().scroll_height() as f64)
    }

    /// Jumps to `#fragment` on the page.
    pub fn go_to_fragment(&mut self, fragment: &str) -> bool {
        let found = self
            .doc
            .as_mut()
            .is_some_and(|doc| doc.scroll_to_fragment(fragment));
        self.bridge.request_redraw_now();
        found
    }
}

impl Engine {
    fn viewport(&self) -> Viewport {
        Viewport::new(
            self.device_width(),
            self.device_height(),
            self.scale as f32,
            ColorScheme::Light,
        )
    }

    fn font_context(&self) -> FontContext {
        let mut ctx = FontContext {
            source_cache: SourceCache::new_shared(),
            collection: Collection::new(CollectionOptions {
                shared: false,
                system_fonts: false,
            }),
        };
        let mut sans = Vec::new();
        for font in &self.fonts {
            let found = ctx
                .collection
                .register_fonts(Blob::new(font.bytes.clone() as _), None);
            let ids: Vec<_> = found.iter().map(|(id, _)| *id).collect();
            if font.generic == GenericFamily::SansSerif {
                sans.extend(ids.iter().copied());
            }
            ctx.collection
                .append_generic_families(font.generic, ids.iter().copied());
        }
        // Every other family a page names falls back to the sans-serif.
        for generic in [
            GenericFamily::SystemUi,
            GenericFamily::UiSansSerif,
            GenericFamily::Cursive,
            GenericFamily::Fantasy,
            GenericFamily::Emoji,
        ] {
            ctx.collection
                .append_generic_families(generic, sans.iter().copied());
        }
        ctx
    }

    fn coords(&self, x: f32, y: f32) -> PointerCoords {
        let scroll = self.doc.as_ref().map(|d| d.viewport_scroll());
        let (sx, sy) = scroll.map_or((0.0, 0.0), |s| (s.x as f32, s.y as f32));
        PointerCoords {
            page_x: x + sx,
            page_y: y + sy,
            screen_x: x,
            screen_y: y,
            client_x: x,
            client_y: y,
        }
    }

    fn send(&mut self, event: UiEvent) {
        if let Some(doc) = &mut self.doc {
            if self.scripted {
                let mut inner = doc.inner_mut();
                blitz_dom::EventDriver::new(&mut *inner, crate::dom::Recorder(&mut self.events))
                    .handle_ui_event(event);
            } else {
                doc.handle_ui_event(event);
            }
        }
        self.bridge.request_redraw_now();
    }
}

impl Bridge {
    pub(crate) fn request_redraw_now(&self) {
        use blitz_traits::shell::ShellProvider as _;
        self.request_redraw();
    }
}

/// DOM-style modifier bits from the worker: Alt 1, Ctrl 2, Meta 4, Shift 8.
fn modifiers(bits: u8) -> Modifiers {
    let mut mods = Modifiers::empty();
    if bits & 1 != 0 {
        mods |= Modifiers::ALT;
    }
    if bits & 2 != 0 {
        mods |= Modifiers::CONTROL;
    }
    if bits & 4 != 0 {
        mods |= Modifiers::META;
    }
    if bits & 8 != 0 {
        mods |= Modifiers::SHIFT;
    }
    mods
}
