//! R: the picture, sound and input over WebRTC (`docs/BROWSER-DESIGN.md` §6
//! and §18.9), for windows with a direct path (LAN, Tailscale).
//!
//! The encoder stays as it is: its access units go into this pipeline's
//! `appsrc` instead of the W socket while the window uses R.
//!
//! `appsrc ! rtph264pay ! webrtcbin` carries the video, with NACK/RTX on and
//! PLI/FIR turned into key frame requests. `appsrc ! rtpopuspay ! webrtcbin`
//! carries the Opus packets of `audio.rs`. A data channel `input` (ordered)
//! brings the window's input. ICE runs over UDP only, with host candidates.
//!
//! The window's candidates are never added (neither those it signals nor
//! `a=candidate` lines in its answer): the path forms from the window's own
//! checks (peer-reflexive), so no one can aim this program's STUN checks at
//! an address (§9). Our own candidates go to the window only for real
//! interfaces (LAN, Tailscale), not container bridges.
//!
//! GStreamer accepts any DTLS certificate. This module compares the
//! window's certificate with the `a=fingerprint` of its answer (SHA-256).
//! Input is taken, and the picture may go over R, only after they match
//! ([`Verdict::Trusted`]).
//!
//! webrtcbin runs its callbacks (data channel messages, promises, signals)
//! on its own thread while holding its lock. A callback here therefore never
//! calls back into webrtcbin (an action signal or a property): it would wait
//! for itself forever. The certificate check runs on the `rtc-stats` thread
//! and on the connection's reader (`Rtc::peer`). Callbacks only read the
//! verdict.
//!
//! libnice's UPnP is turned off: it would ask the router to open our ports
//! to the internet.
//!
//! The offer, the candidates and the answer travel over the window's checked
//! WebSocket (through the server program), never in a log.

use base64::Engine as _;
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app as gst_app;
use gstreamer_sdp as gst_sdp;
use gstreamer_webrtc as gst_webrtc;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The longest data channel message taken (an input event is ~100 bytes).
pub const CHANNEL_CAP: usize = 4096;
/// The longest SDP taken from the window.
pub const SDP_CAP: usize = 64 * 1024;
/// How often the sender's statistics are read.
const STATS_EVERY: Duration = Duration::from_secs(1);
/// How often the certificate is looked at until it is known.
const CHECK_EVERY: Duration = Duration::from_millis(100);
/// What the browser needs when the payloader has seen no SPS yet.
const H264_FMTP: &str =
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n";

/// What happens in R, told to the connection.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Offer(String),
    Candidate {
        mline: u32,
        candidate: String,
    },
    /// The ICE connection state (`new`, `checking`, `connected`,
    /// `completed`, `failed`, `disconnected`, `closed`).
    State(&'static str),
    /// A message on the `input` channel.
    Input(serde_json::Value),
    ChannelOpen,
    ChannelClosed,
    /// The window asked for a key frame (PLI or FIR).
    KeyFrame,
    /// The window's DTLS certificate does not match its answer.
    PeerRefused,
    /// From the window's RTCP receiver reports: round trip (ms) and the
    /// fraction of packets lost (0 to 1).
    Report {
        rtt_ms: Option<f64>,
        lost: Option<f64>,
    },
}

pub type Events = Arc<dyn Fn(Event) + Send + Sync>;

/// The pipeline, as text.
pub fn describe() -> String {
    "appsrc name=vsrc is-live=true format=time do-timestamp=true block=false max-bytes=8388608 \
     caps=video/x-h264,stream-format=byte-stream,alignment=au ! \
     rtph264pay aggregate-mode=zero-latency config-interval=-1 pt=96 mtu=1200 ! \
     application/x-rtp,media=video,encoding-name=H264,payload=96,clock-rate=90000,\
     rtcp-fb-nack=(boolean)true,rtcp-fb-nack-pli=(boolean)true,rtcp-fb-ccm-fir=(boolean)true ! \
     rtc. \
     appsrc name=asrc is-live=true format=time do-timestamp=true block=false max-bytes=65536 \
     caps=audio/x-opus,channel-mapping-family=(int)0,channels=(int)2,rate=(int)48000 ! \
     rtpopuspay pt=111 mtu=1200 ! \
     application/x-rtp,media=audio,encoding-name=OPUS,payload=111,clock-rate=48000 ! \
     rtc. \
     webrtcbin name=rtc bundle-policy=max-bundle"
        .to_string()
}

/// The offer as browsers take it: before the first key frame the payloader
/// knows no profile, so the `fmtp` line is added when it is missing.
pub fn complete_offer(sdp: &str) -> String {
    if sdp.contains("a=fmtp:96") {
        return sdp.to_string();
    }
    sdp.replacen(
        "a=rtpmap:96 H264/90000\r\n",
        &format!("a=rtpmap:96 H264/90000\r\n{H264_FMTP}"),
        1,
    )
}

/// Interfaces whose addresses are offered to the window: not loopback,
/// container or VM bridges, or virtual links.
pub fn offered_interface(name: &str) -> bool {
    const SKIPPED: [&str; 18] = [
        "lo", "docker", "br-", "veth", "virbr", "cni", "flannel", "podman", "lxc", "lxdbr",
        "incusbr", "vnet", "vboxnet", "vmnet", "tap", "macvtap", "kube", "cilium",
    ];
    !SKIPPED.iter().any(|prefix| name.starts_with(prefix))
}

/// The addresses of offered interfaces, read at start.
pub fn offered_addresses() -> Vec<IpAddr> {
    let mut out = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `list`; it is freed below.
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return out;
    }
    let mut at = list;
    while !at.is_null() {
        // SAFETY: `at` walks the list getifaddrs gave.
        let entry = unsafe { &*at };
        at = entry.ifa_next;
        if entry.ifa_addr.is_null() || entry.ifa_name.is_null() {
            continue;
        }
        // SAFETY: a NUL-terminated interface name from getifaddrs.
        let name = unsafe { std::ffi::CStr::from_ptr(entry.ifa_name) }.to_string_lossy();
        if !offered_interface(&name) {
            continue;
        }
        // SAFETY: the family says which sockaddr it is.
        let family = i32::from(unsafe { (*entry.ifa_addr).sa_family });
        if family == libc::AF_INET {
            // SAFETY: an AF_INET address is a sockaddr_in.
            let sin = unsafe { &*(entry.ifa_addr as *const libc::sockaddr_in) };
            out.push(IpAddr::from(
                u32::from_be(sin.sin_addr.s_addr).to_be_bytes(),
            ));
        } else if family == libc::AF_INET6 {
            // SAFETY: an AF_INET6 address is a sockaddr_in6.
            let sin6 = unsafe { &*(entry.ifa_addr as *const libc::sockaddr_in6) };
            out.push(IpAddr::from(sin6.sin6_addr.s6_addr));
        }
    }
    // SAFETY: the list getifaddrs gave.
    unsafe { libc::freeifaddrs(list) };
    out
}

/// Whether an address can carry R: not loopback, unspecified, link-local
/// or multicast (the stream unit's `IPAddressDeny` refuses those anyway).
pub fn routable(address: &IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => {
            !(v4.is_loopback() || v4.is_unspecified() || v4.is_link_local() || v4.is_multicast())
        }
        IpAddr::V6(v6) => {
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unicast_link_local()
                || v6.is_multicast())
        }
    }
}

/// Whether one of our candidates goes to the window: UDP, on an offered
/// interface's routable address.
pub fn offered_candidate(candidate: &str, offered: &[IpAddr]) -> bool {
    let line = candidate.strip_prefix("a=").unwrap_or(candidate);
    let fields: Vec<&str> = line.split_ascii_whitespace().collect();
    if fields.len() < 8 || !fields[0].starts_with("candidate:") || fields[6] != "typ" {
        return false;
    }
    fields[2].eq_ignore_ascii_case("udp")
        && fields[4]
            .parse::<IpAddr>()
            .is_ok_and(|address| routable(&address) && offered.contains(&address))
}

/// The answer without candidates: none of the window's are added.
pub fn strip_candidates(sdp: &str) -> String {
    sdp.split_inclusive('\n')
        .filter(|line| {
            let line = line.trim_start();
            !line.starts_with("a=candidate") && !line.starts_with("a=end-of-candidates")
        })
        .collect()
}

/// The answer's certificate fingerprint: every `a=fingerprint` line must be
/// SHA-256 and the same (one certificate for the bundle).
pub fn answer_fingerprint(sdp: &str) -> Result<[u8; 32], String> {
    let mut found: Option<[u8; 32]> = None;
    for line in sdp.lines() {
        let Some(rest) = line.trim().strip_prefix("a=fingerprint:") else {
            continue;
        };
        let (hash, hex) = rest
            .trim()
            .split_once(' ')
            .ok_or("a fingerprint line without a hash")?;
        if !hash.eq_ignore_ascii_case("sha-256") {
            return Err("a fingerprint other than SHA-256".to_string());
        }
        let bytes: Vec<u8> = hex
            .trim()
            .split(':')
            .map(|b| u8::from_str_radix(b, 16))
            .collect::<Result<_, _>>()
            .map_err(|_| "a fingerprint that is not hex".to_string())?;
        let bytes: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "a fingerprint of the wrong length".to_string())?;
        if found.is_some_and(|f| f != bytes) {
            return Err("two different fingerprints".to_string());
        }
        found = Some(bytes);
    }
    found.ok_or_else(|| "an answer without a fingerprint".to_string())
}

/// SHA-256 of a PEM certificate's DER bytes.
pub fn certificate_fingerprint(pem: &str) -> Option<[u8; 32]> {
    let body = pem
        .split("-----BEGIN CERTIFICATE-----")
        .nth(1)?
        .split("-----END CERTIFICATE-----")
        .next()?;
    let b64: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    let der = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    if der.is_empty() {
        return None;
    }
    let mut sum = gst::glib::Checksum::new(gst::glib::ChecksumType::Sha256)?;
    sum.update(&der);
    sum.digest().try_into().ok()
}

/// Whether the window's DTLS certificate matches its answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// No answer, or no certificate yet.
    Unknown,
    Trusted,
    Refused,
}

/// The expected fingerprint and the verdict, shared with the pipeline's
/// threads.
#[derive(Default)]
struct PeerCheck {
    expected: Mutex<Option<[u8; 32]>>,
    /// 0 unknown, 1 trusted, 2 refused; never goes back to 0.
    verdict: AtomicU8,
    /// Whether [`Event::PeerRefused`] was sent (once).
    told: AtomicBool,
}

impl PeerCheck {
    /// Sends [`Event::PeerRefused`] the first time only.
    fn refuse(&self, events: &Events) {
        if !self.told.swap(true, Ordering::SeqCst) {
            events(Event::PeerRefused);
        }
    }

    fn verdict(&self) -> Verdict {
        match self.verdict.load(Ordering::SeqCst) {
            1 => Verdict::Trusted,
            2 => Verdict::Refused,
            _ => Verdict::Unknown,
        }
    }

    /// Reads the remote certificates of the DTLS transports once both an
    /// answer and a certificate are there. Every certificate present must
    /// match.
    fn check(&self, webrtc: &gst::Element) -> Verdict {
        let now = self.verdict();
        if now != Verdict::Unknown {
            return now;
        }
        let Some(expected) = *self
            .expected
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
        else {
            return Verdict::Unknown;
        };
        let certificates = remote_certificates(webrtc);
        if certificates.is_empty() {
            return Verdict::Unknown;
        }
        let trusted = certificates
            .iter()
            .all(|pem| certificate_fingerprint(pem) == Some(expected));
        let verdict = if trusted { 1 } else { 2 };
        // The first verdict stays.
        let _ = self
            .verdict
            .compare_exchange(0, verdict, Ordering::SeqCst, Ordering::SeqCst);
        self.verdict()
    }
}

/// An object property that may be missing on older GStreamers.
fn object_property(object: &gst::glib::Object, name: &str) -> Option<gst::glib::Object> {
    object
        .find_property(name)
        .filter(|p| p.value_type().is_a(gst::glib::Object::static_type()))
        .and_then(|_| object.property::<Option<gst::glib::Object>>(name))
}

/// The DTLS transports' remote certificates (PEM): the senders' and the
/// data channels'.
fn remote_certificates(webrtc: &gst::Element) -> Vec<String> {
    let mut transports: Vec<gst::glib::Object> = Vec::new();
    for index in 0..2i32 {
        let transceiver = webrtc
            .emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>("get-transceiver", &[&index]);
        if let Some(transport) = transceiver
            .and_then(|t| object_property(t.upcast_ref(), "sender"))
            .and_then(|sender| object_property(&sender, "transport"))
        {
            transports.push(transport);
        }
    }
    if let Some(transport) = object_property(webrtc.upcast_ref(), "sctp-transport")
        .and_then(|sctp| object_property(&sctp, "transport"))
    {
        transports.push(transport);
    }
    transports
        .iter()
        .filter(|t| t.find_property("remote-certificate").is_some())
        .filter_map(|t| t.property::<Option<String>>("remote-certificate"))
        .filter(|pem| !pem.is_empty())
        .collect()
}

fn state_name(state: gst_webrtc::WebRTCICEConnectionState) -> &'static str {
    use gst_webrtc::WebRTCICEConnectionState as S;
    match state {
        S::New => "new",
        S::Checking => "checking",
        S::Connected => "connected",
        S::Completed => "completed",
        S::Failed => "failed",
        S::Disconnected => "disconnected",
        S::Closed => "closed",
        _ => "unknown",
    }
}

/// The round trip and loss in the window's receiver reports.
fn read_report(stats: &gst::StructureRef) -> Event {
    let mut rtt_ms: Option<f64> = None;
    let mut lost: Option<f64> = None;
    for (_, value) in stats.iter() {
        let Ok(entry) = value.get::<gst::Structure>() else {
            continue;
        };
        if entry.get::<gst_webrtc::WebRTCStatsType>("type")
            != Ok(gst_webrtc::WebRTCStatsType::RemoteInboundRtp)
        {
            continue;
        }
        if let Ok(rtt) = entry.get::<f64>("round-trip-time")
            && rtt > 0.0
        {
            rtt_ms = Some(rtt_ms.map_or(rtt * 1000.0, |r| r.min(rtt * 1000.0)));
        }
        if let Ok(fraction) = entry.get::<f64>("fraction-lost") {
            lost = Some(lost.map_or(fraction, |l| l.max(fraction)));
        }
    }
    Event::Report { rtt_ms, lost }
}

pub struct Rtc {
    pipeline: gst::Pipeline,
    webrtc: gst::Element,
    vsrc: gst_app::AppSrc,
    asrc: gst_app::AppSrc,
    channel: Mutex<Option<gst_webrtc::WebRTCDataChannel>>,
    check: Arc<PeerCheck>,
    stop: Arc<AtomicBool>,
    stats: Option<std::thread::JoinHandle<()>>,
    /// Text for the window on the `input` channel, sent by the `rtc-send`
    /// thread: a webrtcbin callback must not call into webrtcbin.
    outbox: Mutex<Option<std::sync::mpsc::SyncSender<String>>>,
}

impl Rtc {
    /// Builds the pipeline, opens the `input` channel and makes the offer
    /// (it arrives as [`Event::Offer`]).
    pub fn start(events: Events) -> Result<Self, String> {
        let pipeline = gst::parse::launch(&describe())
            .map_err(|e| {
                format!(
                    "WebRTC cannot be built: {}",
                    crate::encoder::short(&e.to_string())
                )
            })?
            .downcast::<gst::Pipeline>()
            .map_err(|_| "the WebRTC description is not a pipeline".to_string())?;
        let by_name = |name: &str| {
            pipeline
                .by_name(name)
                .ok_or_else(|| format!("the WebRTC pipeline lacks `{name}`"))
        };
        let webrtc = by_name("rtc")?;
        let vsrc = by_name("vsrc")?
            .downcast::<gst_app::AppSrc>()
            .map_err(|_| "vsrc is not an appsrc".to_string())?;
        let asrc = by_name("asrc")?
            .downcast::<gst_app::AppSrc>()
            .map_err(|_| "asrc is not an appsrc".to_string())?;

        let ice = webrtc
            .property::<Option<gst::glib::Object>>("ice-agent")
            .ok_or("webrtcbin has no ICE agent (is the nice plugin there?)")?;
        if !ice.has_property_with_type("ice-tcp", bool::static_type()) {
            return Err("the ICE agent cannot turn off TCP".to_string());
        }
        ice.set_property("ice-tcp", false);

        // libnice maps each candidate's port on the router (UPnP) unless told
        // not to. Its agent shows on the nicesrc/nicesink webrtcbin adds,
        // before gathering. Our candidates go out only once it is off.
        let upnp_off = Arc::new(AtomicBool::new(false));
        {
            let upnp_off = upnp_off.clone();
            pipeline.connect_deep_element_added(move |_, _, element| {
                if let Some(agent) = object_property(element.upcast_ref(), "agent")
                    && agent.has_property_with_type("upnp", bool::static_type())
                {
                    agent.set_property("upnp", false);
                    upnp_off.store(!agent.property::<bool>("upnp"), Ordering::SeqCst);
                }
            });
        }

        // PLI and FIR come up from the payloader as a key unit request.
        if let Some(pad) = vsrc.static_pad("src") {
            let events = events.clone();
            pad.add_probe(gst::PadProbeType::EVENT_UPSTREAM, move |_, info| {
                if let Some(gst::PadProbeData::Event(event)) = &info.data
                    && event
                        .structure()
                        .is_some_and(|s| s.name() == "GstForceKeyUnit")
                {
                    events(Event::KeyFrame);
                }
                gst::PadProbeReturn::Ok
            });
        }
        {
            let events = events.clone();
            let offered = offered_addresses();
            let upnp_off = upnp_off.clone();
            webrtc.connect("on-ice-candidate", false, move |values| {
                let mline = values.get(1).and_then(|v| v.get::<u32>().ok());
                let candidate = values.get(2).and_then(|v| v.get::<String>().ok());
                if let (Some(mline), Some(candidate)) = (mline, candidate)
                    && upnp_off.load(Ordering::SeqCst)
                    && offered_candidate(&candidate, &offered)
                {
                    events(Event::Candidate { mline, candidate });
                }
                None
            });
        }
        {
            let events = events.clone();
            webrtc.connect_notify(Some("ice-connection-state"), move |element, _| {
                let state = element
                    .property::<gst_webrtc::WebRTCICEConnectionState>("ice-connection-state");
                events(Event::State(state_name(state)));
            });
        }
        pipeline
            .set_state(gst::State::Playing)
            .map_err(|_| "WebRTC would not start".to_string())?;

        let check = Arc::new(PeerCheck::default());
        let rtc = Self {
            pipeline,
            webrtc: webrtc.clone(),
            vsrc,
            asrc,
            channel: Mutex::new(None),
            check: check.clone(),
            stop: Arc::new(AtomicBool::new(false)),
            stats: None,
            outbox: Mutex::new(None),
        };
        let channel = webrtc.emit_by_name::<Option<gst_webrtc::WebRTCDataChannel>>(
            "create-data-channel",
            &[
                &"input",
                &Some(
                    gst::Structure::builder("config")
                        .field("ordered", true)
                        .build(),
                ),
            ],
        );
        let Some(channel) = channel else {
            return Err("the input channel could not be made".to_string());
        };
        {
            // Ends when the outbox goes with this Rtc.
            let (tx, rx) = std::sync::mpsc::sync_channel::<String>(8);
            let weak = channel.downgrade();
            std::thread::Builder::new()
                .name("rtc-send".into())
                .spawn(move || {
                    while let Ok(text) = rx.recv() {
                        let Some(channel) = weak.upgrade() else {
                            return;
                        };
                        channel.send_string(Some(&text));
                    }
                })
                .map_err(|e| format!("rtc-send: {e}"))?;
            *rtc.outbox
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(tx);
        }
        {
            let events = events.clone();
            channel.connect_on_open(move |_| events(Event::ChannelOpen));
        }
        {
            let events = events.clone();
            channel.connect_on_close(move |_| events(Event::ChannelClosed));
        }
        {
            let events = events.clone();
            let check = check.clone();
            channel.connect_on_message_string(move |_, text| {
                let Some(text) = text.filter(|t| t.len() <= CHANNEL_CAP) else {
                    return;
                };
                // Nothing from a peer whose certificate is not the answer's.
                // On webrtcbin's thread: only the verdict found elsewhere.
                match check.verdict() {
                    Verdict::Trusted => {}
                    Verdict::Refused => {
                        check.refuse(&events);
                        return;
                    }
                    Verdict::Unknown => return,
                }
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(text) {
                    events(Event::Input(value));
                }
            });
        }
        *rtc.channel
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(channel);
        for index in 0..2i32 {
            if let Some(transceiver) = webrtc
                .emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>(
                    "get-transceiver",
                    &[&index],
                )
            {
                transceiver.set_direction(gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
                if index == 0 {
                    transceiver.set_property("do-nack", true);
                }
            }
        }

        let offer_events = events.clone();
        let element = webrtc.clone();
        let offer_upnp_off = upnp_off.clone();
        let promise = gst::Promise::with_change_func(move |reply| {
            let offer = reply
                .ok()
                .flatten()
                .and_then(|r| r.get::<gst_webrtc::WebRTCSessionDescription>("offer").ok());
            let Some(offer) = offer else {
                offer_events(Event::State("failed"));
                return;
            };
            let Ok(text) = offer.sdp().as_text() else {
                offer_events(Event::State("failed"));
                return;
            };
            let text = complete_offer(&text);
            let Ok(message) = gst_sdp::SDPMessage::parse_buffer(text.as_bytes()) else {
                offer_events(Event::State("failed"));
                return;
            };
            let offer = gst_webrtc::WebRTCSessionDescription::new(
                gst_webrtc::WebRTCSDPType::Offer,
                message,
            );
            // Gathering starts with the local description: never with UPnP
            // still on (a GStreamer that hides the agent ends R here).
            if !offer_upnp_off.load(Ordering::SeqCst) {
                offer_events(Event::State("failed"));
                return;
            }
            element.emit_by_name::<()>("set-local-description", &[&offer, &None::<gst::Promise>]);
            offer_events(Event::Offer(text));
        });
        webrtc.emit_by_name::<()>("create-offer", &[&None::<gst::Structure>, &promise]);

        let mut rtc = rtc;
        let stop = rtc.stop.clone();
        let element = webrtc.downgrade();
        rtc.stats = std::thread::Builder::new()
            .name("rtc-stats".into())
            .spawn(move || {
                let mut last_stats = std::time::Instant::now();
                while !stop.load(Ordering::Relaxed) {
                    std::thread::sleep(CHECK_EVERY);
                    let Some(element) = element.upgrade() else {
                        break;
                    };
                    if check.check(&element) == Verdict::Refused {
                        check.refuse(&events);
                    }
                    if last_stats.elapsed() < STATS_EVERY {
                        continue;
                    }
                    last_stats = std::time::Instant::now();
                    let events = events.clone();
                    let promise = gst::Promise::with_change_func(move |reply| {
                        if let Ok(Some(stats)) = reply {
                            events(read_report(stats));
                        }
                    });
                    element.emit_by_name::<()>("get-stats", &[&None::<gst::Pad>, &promise]);
                }
            })
            .ok();
        Ok(rtc)
    }

    /// The window's answer: its fingerprint is kept for the certificate
    /// check, its candidates are dropped. A second answer is refused.
    pub fn answer(&self, sdp: &str) -> Result<(), String> {
        if sdp.len() > SDP_CAP {
            return Err("the answer is too long".to_string());
        }
        let fingerprint = answer_fingerprint(sdp)?;
        {
            let mut expected = self
                .check
                .expected
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if expected.is_some() {
                return Err("a second answer".to_string());
            }
            *expected = Some(fingerprint);
        }
        let sdp = strip_candidates(sdp);
        let message = gst_sdp::SDPMessage::parse_buffer(sdp.as_bytes())
            .map_err(|_| "the answer is not SDP".to_string())?;
        let answer =
            gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Answer, message);
        self.webrtc
            .emit_by_name::<()>("set-remote-description", &[&answer, &None::<gst::Promise>]);
        Ok(())
    }

    /// Whether the window's certificate matches its answer.
    pub fn peer(&self) -> Verdict {
        self.check.check(&self.webrtc)
    }

    /// An access unit from the encoder.
    pub fn push_video(&self, data: Vec<u8>, key: bool) {
        let mut buffer = gst::Buffer::from_mut_slice(data);
        if !key && let Some(buffer) = buffer.get_mut() {
            buffer.set_flags(gst::BufferFlags::DELTA_UNIT);
        }
        let _ = self.vsrc.push_buffer(buffer);
    }

    /// An Opus packet.
    pub fn push_audio(&self, packet: &[u8]) {
        let _ = self
            .asrc
            .push_buffer(gst::Buffer::from_mut_slice(packet.to_vec()));
    }
}

/// The answer to the window's `ping {t}` on the `input` channel: it times
/// R's path with it and goes back to W when the answers stop
/// (PROTOCOL.md, "WebRTC (R)").
pub fn pong_for(message: &serde_json::Value) -> Option<String> {
    if message.get("type").and_then(serde_json::Value::as_str) != Some("ping") {
        return None;
    }
    let t = message.get("t")?.as_f64().filter(|t| t.is_finite())?;
    Some(serde_json::json!({"type": "pong", "t": t}).to_string())
}

/// Pongs go out at most every 0.1 s, whatever the window sends.
#[derive(Debug, Default)]
pub struct PongGate {
    last: Option<f64>,
}

impl PongGate {
    pub fn allow(&mut self, now: f64) -> bool {
        if self.last.is_some_and(|last| now - last < 0.1 - 1e-9) {
            return false;
        }
        self.last = Some(now);
        true
    }
}

impl Rtc {
    /// Where text for the window on the `input` channel goes: the
    /// `rtc-send` thread sends it (a full outbox drops it). The thread holds
    /// the channel weakly, so it never keeps R alive.
    pub fn outbox(&self) -> Option<std::sync::mpsc::SyncSender<String>> {
        self.outbox
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

impl Drop for Rtc {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        self.outbox
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(channel) = self
            .channel
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            channel.close();
        }
        let _ = self.pipeline.set_state(gst::State::Null);
        if let Some(stats) = self.stats.take() {
            let _ = stats.join();
        }
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_ping_on_the_channel_gets_its_pong_at_most_ten_times_a_second() {
        let ping = serde_json::json!({"type": "ping", "t": 1234.5});
        assert_eq!(
            pong_for(&ping).as_deref(),
            Some(r#"{"t":1234.5,"type":"pong"}"#)
        );
        assert_eq!(pong_for(&serde_json::json!({"type": "ping"})), None);
        assert_eq!(
            pong_for(&serde_json::json!({"type": "ping", "t": "x"})),
            None
        );
        assert_eq!(
            pong_for(&serde_json::json!({"type": "input", "t": 1})),
            None
        );
        let mut gate = PongGate::default();
        assert!(gate.allow(10.0));
        assert!(!gate.allow(10.05), "too soon");
        assert!(gate.allow(10.1));
    }
    use super::*;

    const CERT: &str = "-----BEGIN CERTIFICATE-----
MIIBdzCCAR2gAwIBAgIUZtez7j4vPWx4lBlld24/nJmLAewwCgYIKoZIzj0EAwIw
ETEPMA0GA1UEAwwGV2ViUlRDMB4XDTI2MTIwODE5MjM0NVoXDTI2MTIwOTE5MjM0
NVowETEPMA0GA1UEAwwGV2ViUlRDMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE
zgH0t8rDck+pI6eDAqUUsL4cfg1CcXMfJ6c4A/1tYmT00ZGkos0asr/++ep7tDsS
dzuqUzZc2D9cze3a+4AyLqNTMFEwHQYDVR0OBBYEFJwCZ3rPjt1RzPunPO9WnXWy
VOG3MB8GA1UdIwQYMBaAFJwCZ3rPjt1RzPunPO9WnXWyVOG3MA8GA1UdEwEB/wQF
MAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhAI4+PVtU3lfwuXuR8sPhmoJVtb9LjBnw
FYYSFMfyG7ZsAiBlOqU8J66Hjn43Eg9zJVtxm+E+6AhvfDCKGZRBVCdzPQ==
-----END CERTIFICATE-----
";
    /// `openssl x509 -noout -fingerprint -sha256` of [`CERT`].
    const CERT_SHA256: &str = "66:09:11:39:57:39:61:E7:64:AE:35:A0:DB:99:8F:9F:46:44:4F:A1:63:5B:C3:20:4D:63:B6:9D:83:C5:11:73";

    fn sha256(hex: &str) -> [u8; 32] {
        let bytes: Vec<u8> = hex
            .split(':')
            .map(|b| u8::from_str_radix(b, 16).unwrap())
            .collect();
        bytes.try_into().unwrap()
    }

    #[test]
    fn the_peers_certificate_is_hashed_as_openssl_does() {
        assert_eq!(certificate_fingerprint(CERT), Some(sha256(CERT_SHA256)));
        assert_eq!(certificate_fingerprint(""), None);
        assert_eq!(
            certificate_fingerprint("-----BEGIN CERTIFICATE-----\n!!\n-----END CERTIFICATE-----"),
            None
        );
    }

    #[test]
    fn the_answer_has_one_sha256_fingerprint() {
        let line = format!("a=fingerprint:sha-256 {CERT_SHA256}\r\n");
        let one = format!(
            "v=0\r\n{line}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n{line}m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n{line}"
        );
        assert_eq!(answer_fingerprint(&one), Ok(sha256(CERT_SHA256)));
        let lower = one.to_lowercase();
        assert_eq!(answer_fingerprint(&lower), Ok(sha256(CERT_SHA256)));
        let other = CERT_SHA256.replace("66:09", "66:0A");
        let two = format!("{one}a=fingerprint:sha-256 {other}\r\n");
        assert!(answer_fingerprint(&two).is_err(), "two certificates");
        assert!(answer_fingerprint("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n").is_err());
        let sha1 =
            "a=fingerprint:sha-1 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33\r\n";
        assert!(
            answer_fingerprint(&format!("{one}{sha1}")).is_err(),
            "a weaker hash beside it"
        );
        assert!(answer_fingerprint("a=fingerprint:sha-256 66:09\r\n").is_err());
        assert!(answer_fingerprint("a=fingerprint:sha-256 zz\r\n").is_err());
        assert!(answer_fingerprint("a=fingerprint:sha-256\r\n").is_err());
    }

    #[test]
    fn the_answers_candidates_are_dropped() {
        let sdp = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\n\
                   a=candidate:1 1 udp 2122260223 127.0.0.1 50000 typ host\r\n\
                   a=candidate:2 1 udp 2122260223 abc.local 50001 typ host\r\n\
                   a=end-of-candidates\r\na=sendonly\r\n";
        let kept = strip_candidates(sdp);
        assert_eq!(
            kept,
            "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=sendonly\r\n"
        );
        assert_eq!(strip_candidates("v=0\na=candidate:x\n"), "v=0\n");
    }

    #[test]
    fn only_real_interfaces_are_offered_to_the_window() {
        for name in ["enp3s0", "wlp2s0", "tailscale0", "eth0", "wg0"] {
            assert!(offered_interface(name), "{name}");
        }
        for name in [
            "lo",
            "docker0",
            "br-3f2a",
            "veth12ab",
            "virbr0",
            "cni0",
            "podman0",
            "lxcbr0",
            "lxdbr0",
            "incusbr0",
            "vboxnet0",
            "vmnet8",
            "tap0",
            "kube-bridge",
        ] {
            assert!(!offered_interface(name), "{name}");
        }
        let offered = [
            IpAddr::V4(std::net::Ipv4Addr::new(192, 168, 1, 27)),
            IpAddr::V4(std::net::Ipv4Addr::new(100, 106, 80, 24)),
        ];
        let host = |address: &str| {
            format!("candidate:1 1 udp 2122260223 {address} 50000 typ host generation 0")
        };
        assert!(offered_candidate(&host("192.168.1.27"), &offered));
        assert!(offered_candidate(
            &format!("a={}", host("100.106.80.24")),
            &offered
        ));
        assert!(!offered_candidate(&host("172.17.0.1"), &offered), "docker0");
        assert!(!offered_candidate(&host("127.0.0.1"), &offered));
        let link_local: IpAddr = "fe80::52e0:85ff:fe2e:8eb1".parse().unwrap();
        assert!(!offered_candidate(
            &host("fe80::52e0:85ff:fe2e:8eb1"),
            &[link_local]
        ));
        assert!(routable(&"fd7a:115c:a1e0::b828:5019".parse().unwrap()));
        assert!(!routable(&"169.254.3.4".parse().unwrap()));
        assert!(!offered_candidate(
            "candidate:1 1 tcp 1518280447 192.168.1.27 9 typ host tcptype passive",
            &offered
        ));
        assert!(!offered_candidate("candidate:1 1 udp", &offered));
        assert!(!offered_addresses().iter().any(IpAddr::is_loopback));
    }

    #[test]
    fn the_offer_gets_an_h264_profile_when_it_has_none() {
        let sdp =
            "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\na=sendonly\r\n";
        let done = complete_offer(sdp);
        assert!(done.contains("a=rtpmap:96 H264/90000\r\na=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n"));
        assert_eq!(complete_offer(&done), done);
    }

    /// With a real Chrome as the window (run by hand):
    /// `RTC_E2E_DIR=<dir> cargo test -p rast-browser-stream chrome_e2e -- --ignored`
    /// while `scripts/rtc-e2e.py <dir>` drives Chrome. Files carry the
    /// signalling.
    #[test]
    #[ignore]
    fn chrome_e2e() {
        use std::io::Write as _;
        let Some(dir) = std::env::var_os("RTC_E2E_DIR").map(std::path::PathBuf::from) else {
            return;
        };
        crate::encoder::init().unwrap();
        let log = Arc::new(Mutex::new(
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("events.log"))
                .unwrap(),
        ));
        let write = |log: &Arc<Mutex<std::fs::File>>, line: String| {
            let mut f = log.lock().unwrap();
            let _ = writeln!(f, "{line}");
        };
        let events_log = log.clone();
        let out_dir = dir.clone();
        let inputs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = inputs.clone();
        let rtc = Arc::new(
            Rtc::start(Arc::new(move |event| match event {
                Event::Input(_) => {
                    counted.fetch_add(1, Ordering::SeqCst);
                    write(&events_log, format!("{event:?}"));
                }
                Event::Offer(sdp) => std::fs::write(out_dir.join("offer.sdp"), sdp).unwrap(),
                Event::Candidate { mline, candidate } => {
                    let mut f = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(out_dir.join("server-cands.jsonl"))
                        .unwrap();
                    let _ = writeln!(
                        f,
                        "{}",
                        serde_json::json!({"candidate": candidate, "sdpMLineIndex": mline})
                    );
                }
                other => write(&events_log, format!("{other:?}")),
            }))
            .unwrap(),
        );
        // H.264 from a test pattern, as the encoder would give it.
        let video = gst::parse::launch(
            "videotestsrc is-live=true pattern=ball ! video/x-raw,width=640,height=360,framerate=30/1 ! \
             x264enc tune=zerolatency speed-preset=ultrafast key-int-max=30 bframes=0 ! \
             video/x-h264,profile=baseline ! h264parse config-interval=-1 ! \
             video/x-h264,stream-format=byte-stream,alignment=au ! appsink name=sink sync=false",
        )
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap();
        let sink = video
            .by_name("sink")
            .unwrap()
            .downcast::<gst_app::AppSink>()
            .unwrap();
        let to_rtc = rtc.clone();
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    let buffer = sample.buffer().ok_or(gst::FlowError::Error)?;
                    let key = !buffer.flags().contains(gst::BufferFlags::DELTA_UNIT);
                    let map = buffer.map_readable().map_err(|_| gst::FlowError::Error)?;
                    to_rtc.push_video(map.as_slice().to_vec(), key);
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        video.set_state(gst::State::Playing).unwrap();
        // Sound: a tone through the real Opus encoder.
        let to_rtc = rtc.clone();
        let mut opus = crate::audio::Opus::start(move |p| to_rtc.push_audio(p)).unwrap();
        let mut answered = false;
        let mut used = false;
        let mut verdict_seen = None;
        let mangled = std::env::var_os("RTC_E2E_MANGLE").is_some();
        let start = std::time::Instant::now();
        let mut next_audio = std::time::Instant::now();
        let mut phase = 0.0f64;
        while start.elapsed() < Duration::from_secs(25) {
            if !answered && let Ok(mut sdp) = std::fs::read_to_string(dir.join("answer.sdp")) {
                // RTC_E2E_MANGLE=1: an answer whose fingerprint is not the
                // window's certificate must end in PeerRefused, no Input.
                if mangled {
                    // The same wrong value on every line (one certificate).
                    let starts: Vec<usize> = sdp
                        .match_indices("a=fingerprint:sha-256 ")
                        .map(|(i, _)| i + 22)
                        .collect();
                    let flipped = if sdp[starts[0]..].starts_with('0') {
                        "1"
                    } else {
                        "0"
                    };
                    for at in starts {
                        sdp.replace_range(at..at + 1, flipped);
                    }
                }
                rtc.answer(&sdp).unwrap();
                answered = true;
                write(&log, "answered".to_string());
            }
            // As in production, the channel's input comes before anyone
            // asks for the verdict. Then the reader asks, as `rtc.use` does:
            // it must answer (webrtcbin's lock is not held for ever).
            if answered && !used && start.elapsed() > Duration::from_secs(12) {
                used = true;
                let (tx, rx) = std::sync::mpsc::channel();
                let asking = rtc.clone();
                std::thread::spawn(move || {
                    let _ = tx.send(asking.peer());
                });
                match rx.recv_timeout(Duration::from_secs(3)) {
                    Ok(verdict) => {
                        write(&log, format!("peer: {verdict:?}"));
                        verdict_seen = Some(verdict);
                    }
                    Err(_) => {
                        write(&log, "peer() BLOCKED".to_string());
                        panic!("peer() blocked: webrtcbin's lock is held");
                    }
                }
            }
            if std::time::Instant::now() >= next_audio {
                next_audio += Duration::from_millis(20);
                let mut frame = Vec::with_capacity(crate::audio::FRAME_BYTES);
                for _ in 0..960 {
                    let v = ((phase).sin() * 6000.0) as i16;
                    phase += 440.0 * 2.0 * std::f64::consts::PI / 48000.0;
                    frame.extend_from_slice(&v.to_le_bytes());
                    frame.extend_from_slice(&v.to_le_bytes());
                }
                opus.push(&frame).unwrap();
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        opus.stop();
        let _ = video.set_state(gst::State::Null);
        write(&log, "done".to_string());
        assert!(answered, "Chrome gave no answer (run scripts/rtc-e2e.py)");
        let inputs = inputs.load(Ordering::SeqCst);
        if mangled {
            assert_eq!(verdict_seen, Some(Verdict::Refused));
            assert_eq!(inputs, 0, "input from a peer that is not the answer's");
        } else {
            assert_eq!(verdict_seen, Some(Verdict::Trusted));
            assert!(inputs > 0, "no input over the channel");
        }
    }

    #[test]
    fn an_offer_has_video_sound_and_the_input_channel() {
        crate::encoder::init().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<Event>();
        let tx = Mutex::new(tx);
        let rtc = Rtc::start(Arc::new(move |e| {
            let _ = tx.lock().unwrap().send(e);
        }))
        .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut offer = None;
        while offer.is_none() && std::time::Instant::now() < deadline {
            if let Ok(Event::Offer(sdp)) = rx.recv_timeout(Duration::from_millis(200)) {
                offer = Some(sdp);
            }
        }
        drop(rtc);
        let offer = offer.expect("an offer");
        assert!(offer.contains("m=video"), "{offer}");
        assert!(offer.contains("H264/90000"), "{offer}");
        assert!(offer.contains("a=fmtp:96"), "{offer}");
        assert!(offer.contains("m=audio"), "{offer}");
        assert!(
            offer.to_ascii_uppercase().contains("OPUS/48000/2"),
            "{offer}"
        );
        assert!(offer.contains("m=application"), "{offer}");
        assert!(offer.contains("a=sendonly"), "{offer}");
        assert!(offer.contains("nack pli"), "{offer}");
    }
}
