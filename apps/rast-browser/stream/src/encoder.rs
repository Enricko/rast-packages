//! The GStreamer pipeline: `appsrc` (BGRx, live) -> the lease's encoder ->
//! `h264parse` -> `appsink` (Annex-B access units).
//!
//! CBR, no B-frames, an infinite GOP with an IDR on request, and a bitrate
//! that changes while it runs (`docs/BROWSER-DESIGN.md` §2.4, §18.9). The
//! pipeline is described as text, so a plugin or property a runtime lacks
//! fails at start, where the caller falls back to x264.

use crate::config::Element;
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

/// A GOP that never ends on its own: key frames come on request.
const GOP_INFINITE: u32 = 1 << 30;

/// The pipeline for `element` at the screen's size, as text.
pub fn describe(element: Element, width: u32, height: u32, fps: u32, kbps: u32) -> String {
    let frame = u64::from(width) * u64::from(height) * 4;
    let source = format!(
        "appsrc name=src is-live=true format=time do-timestamp=true block=false max-bytes={} \
         caps=video/x-raw,format=BGRx,width={width},height={height},framerate={fps}/1 ! ",
        frame * 3
    );
    let encoder = match element {
        // The captured BGRx goes straight in (no CPU colour conversion: §2.4).
        Element::Nvh264enc => format!(
            "nvh264enc name=enc preset=p1 tune=ultra-low-latency zerolatency=true rc-mode=cbr \
             bframes=0 gop-size=-1 bitrate={kbps} ! video/x-h264,profile=baseline"
        ),
        Element::Vah264enc => format!(
            "vapostproc ! video/x-raw(memory:VAMemory),format=NV12 ! \
             vah264enc name=enc rate-control=cbr b-frames=0 target-usage=7 ref-frames=1 \
             cpb-size={} bitrate={kbps} ! video/x-h264,profile=constrained-baseline",
            (kbps / 10).max(1)
        ),
        Element::X264enc => format!(
            "videoconvert ! video/x-raw,format=I420 ! \
             x264enc name=enc tune=zerolatency speed-preset=ultrafast intra-refresh=false bframes=0 \
             key-int-max={GOP_INFINITE} vbv-buf-capacity=100 bitrate={kbps} ! video/x-h264,profile=baseline"
        ),
    };
    format!(
        "{source}{encoder} ! h264parse config-interval=-1 ! \
         video/x-h264,stream-format=byte-stream,alignment=au ! \
         appsink name=sink sync=false max-buffers=8 drop=false"
    )
}

/// A running pipeline.
pub struct Encoder {
    pipeline: gst::Pipeline,
    src: gst_app::AppSrc,
    enc: gst::Element,
    element: Element,
    frame_len: u64,
    key_count: u32,
}

/// Starts gstreamer (once; later calls are cheap).
pub fn init() -> Result<(), String> {
    gst::init().map_err(|e| format!("GStreamer would not start ({e})"))
}

impl Encoder {
    /// Builds and starts the pipeline. `on_au` gets each access unit (and
    /// whether it is a key frame) on a GStreamer thread; `on_error` gets the
    /// text of a pipeline error.
    pub fn start(
        element: Element,
        width: u32,
        height: u32,
        fps: u32,
        kbps: u32,
        on_au: impl Fn(Vec<u8>, bool) + Send + Sync + 'static,
        on_error: impl Fn(String) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let text = describe(element, width, height, fps, kbps);
        let pipeline = gst::parse::launch(&text)
            .map_err(|e| {
                format!(
                    "{} cannot be built: {}",
                    element.name(),
                    short(&e.to_string())
                )
            })?
            .downcast::<gst::Pipeline>()
            .map_err(|_| "the encoder description is not a pipeline".to_string())?;
        let by_name = |name: &str| {
            pipeline
                .by_name(name)
                .ok_or_else(|| format!("the pipeline lacks `{name}`"))
        };
        let src = by_name("src")?
            .downcast::<gst_app::AppSrc>()
            .map_err(|_| "src is not an appsrc".to_string())?;
        let sink = by_name("sink")?
            .downcast::<gst_app::AppSink>()
            .map_err(|_| "sink is not an appsink".to_string())?;
        let enc = by_name("enc")?;
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    let buffer = sample.buffer().ok_or(gst::FlowError::Error)?;
                    let map = buffer.map_readable().map_err(|_| gst::FlowError::Error)?;
                    let key = !buffer.flags().contains(gst::BufferFlags::DELTA_UNIT);
                    on_au(map.as_slice().to_vec(), key);
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        if let Some(bus) = pipeline.bus() {
            bus.set_sync_handler(move |_, message| {
                if let gst::MessageView::Error(error) = message.view() {
                    on_error(short(&error.error().to_string()));
                }
                gst::BusSyncReply::Drop
            });
        }
        pipeline
            .set_state(gst::State::Playing)
            .map_err(|_| format!("{} would not start", element.name()))?;
        Ok(Self {
            pipeline,
            src,
            enc,
            element,
            frame_len: u64::from(width) * u64::from(height) * 4,
            key_count: 0,
        })
    }

    pub fn element(&self) -> Element {
        self.element
    }

    /// Gives the encoder a frame of BGRx bytes.
    pub fn push(&self, frame: &[u8]) -> Result<(), String> {
        let mut buffer =
            gst::Buffer::with_size(frame.len()).map_err(|_| "no memory for a frame".to_string())?;
        {
            let buffer = buffer.get_mut().ok_or("a new buffer is not writable")?;
            buffer
                .map_writable()
                .map_err(|_| "a new buffer is not mappable".to_string())?
                .as_mut_slice()
                .copy_from_slice(frame);
        }
        self.src
            .push_buffer(buffer)
            .map(|_| ())
            .map_err(|e| format!("the encoder refused a frame ({e})"))
    }

    /// Bytes waiting in front of the encoder.
    pub fn backlog(&self) -> u64 {
        self.src.current_level_bytes()
    }

    pub fn frame_len(&self) -> u64 {
        self.frame_len
    }

    /// The next frame pushed comes out as an IDR.
    pub fn force_key(&mut self) {
        let event = gst_video::UpstreamForceKeyUnitEvent::builder()
            .all_headers(true)
            .count(self.key_count)
            .build();
        self.key_count = self.key_count.wrapping_add(1);
        self.enc.send_event(event);
    }

    pub fn set_bitrate(&self, kbps: u32) {
        self.enc.set_property("bitrate", kbps);
    }

    pub fn stop(self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

/// A GStreamer message cut to a line for logs and for the server.
pub(crate) fn short(text: &str) -> String {
    text.lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(200)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_element_has_its_pipeline() {
        let nv = describe(Element::Nvh264enc, 1280, 720, 60, 3000);
        assert!(nv.contains(
            "format=BGRx,width=1280,height=720,framerate=60/1 ! nvh264enc name=enc preset=p1"
        ));
        assert!(nv.contains("bframes=0 gop-size=-1 bitrate=3000"));
        assert!(!nv.contains("videoconvert"), "NVENC takes BGRx directly");
        let va = describe(Element::Vah264enc, 1920, 1080, 60, 4000);
        assert!(va.contains("vapostproc ! video/x-raw(memory:VAMemory),format=NV12 ! vah264enc"));
        assert!(va.contains(
            "rate-control=cbr b-frames=0 target-usage=7 ref-frames=1 cpb-size=400 bitrate=4000"
        ));
        let x = describe(Element::X264enc, 1280, 720, 30, 3000);
        assert!(x.contains("videoconvert ! video/x-raw,format=I420 ! x264enc name=enc tune=zerolatency speed-preset=ultrafast intra-refresh=false bframes=0"));
        assert!(x.contains("vbv-buf-capacity=100 bitrate=3000"));
        for text in [&nv, &va, &x] {
            assert!(text.contains("h264parse config-interval=-1 ! video/x-h264,stream-format=byte-stream,alignment=au ! appsink name=sink"));
            assert!(text.starts_with("appsrc name=src is-live=true"));
        }
    }

    #[test]
    fn gstreamer_messages_are_cut_to_a_line() {
        assert_eq!(short("one\ntwo"), "one");
        assert_eq!(short(&"x".repeat(500)).len(), 200);
    }
}
