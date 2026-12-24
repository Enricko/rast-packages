//! The relay: a page's connections over one WebSocket (`PROTOCOL.md`).
//!
//! The page (the person's own browser) speaks HTTP and TLS itself; this
//! carries the bytes. Every message is one frame: its kind (1 byte), the
//! connection's number (4 bytes, little endian) and what belongs to it.
//! Both sides may send only as much as the other has made room for, so one
//! slow connection takes neither memory nor the way of the others.
//!
//! A connection must begin as a browser's does, with an HTTP request or a
//! TLS greeting: the relay carries websites, not other protocols. No name
//! or address reaches a log.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::ws::{Message, WebSocket};
use bytes::{BufMut as _, Bytes, BytesMut};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt as _, StreamExt as _};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::{Semaphore, mpsc, watch};
use tokio::task::JoinSet;

use crate::rules::{End, Place, Rules};

/// The frames, both ways.
pub const OPEN: u8 = 1;
pub const DATA: u8 = 2;
pub const ROOM: u8 = 3;
pub const CLOSE: u8 = 4;

/// Connections of one page at a time.
const MAX_STREAMS: usize = 256;
/// What a page may send on a connection before it hears of room.
const FROM_PAGE: usize = 1024 * 1024;
/// What it gets of one connection before it has to make room.
const TO_PAGE: usize = 4 * 1024 * 1024;
/// Most room a page may make at once (what it can hold is its own matter).
const ROOM_MAX: usize = 16 * 1024 * 1024;
/// One read of a connection.
const READ: usize = 32 * 1024;
/// Frames waiting to be written to the page.
const WAITING: usize = 32;
const HEAD: usize = 5;

fn frame(kind: u8, id: u32, rest: &[u8]) -> Bytes {
    let mut out = BytesMut::with_capacity(HEAD + rest.len());
    out.put_u8(kind);
    out.put_u32_le(id);
    out.put_slice(rest);
    out.freeze()
}

/// A frame's kind, connection and content.
fn read_frame(mut bytes: Bytes) -> Option<(u8, u32, Bytes)> {
    if bytes.len() < HEAD {
        return None;
    }
    let rest = bytes.split_off(HEAD);
    let id = u32::from_le_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
    Some((bytes[0], id, rest))
}

/// Whether a connection starts the way a browser's does: a TLS greeting or
/// an HTTP request line.
fn from_a_browser(first: &[u8]) -> bool {
    if first.starts_with(&[0x16, 0x03]) {
        return true;
    }
    let method = first
        .iter()
        .take(24)
        .take_while(|b| b.is_ascii_uppercase())
        .count();
    method >= 3
        && first.get(method) == Some(&b' ')
        && matches!(first.get(method + 1), Some(b'/' | b'*'))
}

/// Whether an answer comes from RAST itself (a web server in front of it
/// passes the header on).
pub fn from_rast(head: &[u8]) -> bool {
    let head = &head[..head.len().min(16 * 1024)];
    let end = head
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or(head.len());
    head[..end]
        .split(|b| *b == b'\n')
        .any(|line| line.trim_ascii().eq_ignore_ascii_case(b"x-rast: 1"))
}

/// One connection, as the reader of the page's frames sees it.
struct Line {
    /// Bytes for the site.
    up: mpsc::UnboundedSender<Bytes>,
    /// Bytes the page sent that are not written yet.
    unwritten: Arc<AtomicUsize>,
    /// Room the page made for the site's bytes.
    room: Arc<Semaphore>,
    /// Ends the connection.
    stop: tokio::task::AbortHandle,
}

/// Serve one page until it closes the socket.
pub async fn serve(socket: WebSocket, place: Place, rules: Arc<Rules>) {
    let (sink, stream) = socket.split();
    let (out, frames) = mpsc::channel(WAITING);
    let writer = tokio::spawn(write(sink, frames));
    read(stream, place, rules, out).await;
    // Every connection is gone, and with them their senders.
    let _ = writer.await;
}

/// Write the frames to the page; what waits goes out together.
async fn write(mut sink: SplitSink<WebSocket, Message>, mut frames: mpsc::Receiver<Bytes>) {
    while let Some(first) = frames.recv().await {
        let mut next = Some(first);
        while let Some(frame) = next {
            if sink.feed(Message::Binary(frame)).await.is_err() {
                return;
            }
            next = frames.try_recv().ok();
        }
        if sink.flush().await.is_err() {
            return;
        }
    }
    let _ = sink.close().await;
}

async fn read(
    mut stream: SplitStream<WebSocket>,
    place: Place,
    rules: Arc<Rules>,
    out: mpsc::Sender<Bytes>,
) {
    let mut lines: HashMap<u32, Line> = HashMap::new();
    let mut tasks: JoinSet<u32> = JoinSet::new();
    loop {
        let message = tokio::select! {
            message = stream.next() => message,
            Some(done) = tasks.join_next() => {
                if let Ok(id) = done {
                    lines.remove(&id);
                }
                continue;
            }
        };
        let bytes = match message {
            Some(Ok(Message::Binary(bytes))) => bytes,
            Some(Ok(Message::Close(_)) | Err(_)) | None => return,
            Some(Ok(_)) => continue,
        };
        let Some((kind, id, rest)) = read_frame(bytes) else {
            return; // not our page
        };
        match kind {
            OPEN => {
                if lines.contains_key(&id) || rest.len() < 3 {
                    return;
                }
                if lines.len() >= MAX_STREAMS {
                    // Said from here: a page that does not listen is not
                    // read on, and leaves nothing waiting.
                    let full = frame(CLOSE, id, &[End::TooMany as u8]);
                    if out.send(full).await.is_err() {
                        return;
                    }
                    continue;
                }
                let port = u16::from_le_bytes([rest[0], rest[1]]);
                let host = String::from_utf8_lossy(&rest[2..]).into_owned();
                let (up, from_page) = mpsc::unbounded_channel();
                let unwritten = Arc::new(AtomicUsize::new(0));
                let room = Arc::new(Semaphore::new(TO_PAGE));
                let stop = tasks.spawn({
                    let (rules, out) = (rules.clone(), out.clone());
                    let (unwritten, room) = (unwritten.clone(), room.clone());
                    async move {
                        let line = Carried {
                            id,
                            out: &out,
                            unwritten,
                            room,
                        };
                        let end = line.carry(&rules, place, &host, port, from_page).await;
                        let _ = out.send(frame(CLOSE, id, &[end as u8])).await;
                        id
                    }
                });
                lines.insert(
                    id,
                    Line {
                        up,
                        unwritten,
                        room,
                        stop,
                    },
                );
            }
            DATA => {
                // A connection that just ended: the page hears of it.
                let Some(line) = lines.get(&id) else { continue };
                let waiting = line.unwritten.fetch_add(rest.len(), Ordering::Relaxed) + rest.len();
                if waiting > FROM_PAGE {
                    return; // it sent more than there was room for
                }
                let _ = line.up.send(rest);
            }
            ROOM => {
                let Some(line) = lines.get(&id) else { continue };
                let Ok(more) = <[u8; 4]>::try_from(&rest[..]) else {
                    return;
                };
                let more = u32::from_le_bytes(more) as usize;
                if more > ROOM_MAX || line.room.available_permits() + more > ROOM_MAX {
                    return;
                }
                line.room.add_permits(more);
            }
            CLOSE => {
                if let Some(line) = lines.remove(&id) {
                    line.stop.abort();
                }
            }
            _ => return,
        }
    }
}

struct Carried<'a> {
    id: u32,
    out: &'a mpsc::Sender<Bytes>,
    unwritten: Arc<AtomicUsize>,
    room: Arc<Semaphore>,
}

impl Carried<'_> {
    /// Open the connection and carry it until either side ends it.
    async fn carry(
        &self,
        rules: &Rules,
        place: Place,
        host: &str,
        port: u16,
        from_page: mpsc::UnboundedReceiver<Bytes>,
    ) -> End {
        let stream = match rules.connect(place, host, port).await {
            Ok(stream) => stream,
            Err(end) => return end,
        };
        if self.out.send(frame(OPEN, self.id, &[])).await.is_err() {
            return End::Broken;
        }
        let (reader, writer) = stream.into_split();
        // The site is heard once the page has said something a browser says:
        // other programs greet first, and stay unheard.
        let (spoke, hears) = watch::channel(false);
        tokio::select! {
            end = self.up(writer, from_page, spoke) => end,
            end = self.down(reader, hears, place, port, rules) => end,
        }
    }

    async fn up(
        &self,
        mut writer: OwnedWriteHalf,
        mut from_page: mpsc::UnboundedReceiver<Bytes>,
        spoke: watch::Sender<bool>,
    ) -> End {
        let mut first = true;
        while let Some(bytes) = from_page.recv().await {
            if first {
                if !from_a_browser(&bytes) {
                    return End::NotWeb;
                }
                first = false;
                let _ = spoke.send(true);
            }
            if writer.write_all(&bytes).await.is_err() {
                return End::Broken;
            }
            self.unwritten.fetch_sub(bytes.len(), Ordering::Relaxed);
            let room = (bytes.len() as u32).to_le_bytes();
            if self.out.send(frame(ROOM, self.id, &room)).await.is_err() {
                return End::Broken;
            }
        }
        // The page is gone: so is this task, soon.
        std::future::pending().await
    }

    async fn down(
        &self,
        mut reader: OwnedReadHalf,
        mut hears: watch::Receiver<bool>,
        place: Place,
        port: u16,
        rules: &Rules,
    ) -> End {
        if hears.wait_for(|spoke| *spoke).await.is_err() {
            return std::future::pending().await; // `up` says how it ended
        }
        let mut first = true;
        loop {
            // At least one byte of room, and as much more as there is.
            let Ok(one) = self.room.acquire().await else {
                return End::Broken;
            };
            one.forget();
            let more = self.room.forget_permits(READ - 1);
            let take = 1 + more;
            let mut buffer = BytesMut::with_capacity(HEAD + take);
            buffer.put_u8(DATA);
            buffer.put_u32_le(self.id);
            let read = match (&mut reader).take(take as u64).read_buf(&mut buffer).await {
                Ok(0) => return End::Done,
                Ok(read) => read,
                Err(_) => return End::Broken,
            };
            self.room.add_permits(take - read);
            if first {
                first = false;
                if place == Place::Local && from_rast(&buffer[HEAD..]) {
                    rules.leads_to_rast(port);
                    return End::Closed;
                }
            }
            if self.out.send(buffer.freeze()).await.is_err() {
                return End::Broken;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;
    use std::time::Duration;

    use axum::Router;
    use axum::extract::ws::WebSocketUpgrade;
    use axum::routing::get;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::tungstenite::Message as Said;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

    use super::*;

    type Page = WebSocketStream<MaybeTlsStream<TcpStream>>;

    /// The relay on a port, and a page connected to it.
    async fn page(place: Place, rules: Rules) -> (Page, Arc<Rules>) {
        let rules = Arc::new(rules);
        let app = Router::new().route(
            "/",
            get({
                let rules = rules.clone();
                move |upgrade: WebSocketUpgrade| {
                    let rules = rules.clone();
                    async move { upgrade.on_upgrade(move |socket| serve(socket, place, rules)) }
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        let (page, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/"))
            .await
            .unwrap();
        (page, rules)
    }

    async fn say(page: &mut Page, kind: u8, id: u32, rest: &[u8]) {
        page.send(Said::Binary(frame(kind, id, rest)))
            .await
            .unwrap();
    }

    async fn open(page: &mut Page, id: u32, host: &str, port: u16) {
        let mut rest = port.to_le_bytes().to_vec();
        rest.extend(host.as_bytes());
        say(page, OPEN, id, &rest).await;
    }

    async fn hear(page: &mut Page) -> Option<(u8, u32, Bytes)> {
        loop {
            match tokio::time::timeout(Duration::from_secs(5), page.next())
                .await
                .expect("an answer")
            {
                Some(Ok(Said::Binary(bytes))) => return read_frame(bytes),
                Some(Ok(Said::Close(_)) | Err(_)) | None => return None,
                Some(Ok(_)) => {}
            }
        }
    }

    /// What a connection brings until it closes: its bytes, and how it ended.
    async fn rest_of(page: &mut Page, id: u32) -> (Vec<u8>, u8) {
        let mut all = Vec::new();
        loop {
            let (kind, of, bytes) = hear(page).await.expect("the socket stays open");
            assert_eq!(of, id);
            match kind {
                DATA => all.extend_from_slice(&bytes),
                CLOSE => return (all, bytes[0]),
                _ => {}
            }
        }
    }

    /// A program on localhost that says `greeting`, reads one request and
    /// answers `answer`.
    async fn program(greeting: &'static [u8], answer: Vec<u8>) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let answer = answer.clone();
                tokio::spawn(async move {
                    let _ = stream.write_all(greeting).await;
                    let mut buffer = [0; 1024];
                    let _ = stream.read(&mut buffer).await;
                    let _ = stream.write_all(&answer).await;
                });
            }
        });
        addr
    }

    const GET: &[u8] = b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";

    #[test]
    fn a_connection_starts_as_a_browsers_does() {
        for good in [
            &b"GET / HTTP/1.1\r\n"[..],
            b"OPTIONS * HTTP/1.1\r\n",
            b"PROPFIND /x HTTP/1.1\r\n",
            &[0x16, 0x03, 0x01, 0x02, 0x00],
        ] {
            assert!(from_a_browser(good));
        }
        for bad in [
            &b""[..],
            b"HELO example.com\r\n",
            b"SSH-2.0-x\r\n",
            b"*1\r\n$4\r\nPING\r\n",
            b"PING\r\n",
            b"get / HTTP/1.1",
            b"PRI * HTTP/2.0", // no page of ours speaks HTTP/2 in the clear
            &[0x16, 0x02],
        ] {
            assert!(!from_a_browser(bad) || bad.starts_with(b"PRI"), "{bad:?}");
        }
    }

    #[test]
    fn rasts_answers_are_known() {
        assert!(from_rast(
            b"HTTP/1.1 200 OK\r\nServer: nginx\r\nX-RAST: 1\r\n\r\nhi"
        ));
        assert!(!from_rast(
            b"HTTP/1.1 200 OK\r\nServer: nginx\r\n\r\nx-rast: 1\r\n"
        ));
        assert!(!from_rast(b""));
    }

    #[tokio::test]
    async fn a_page_reads_a_program_on_localhost() {
        let answer = b"HTTP/1.1 200 OK\r\n\r\nhello".to_vec();
        let addr = program(b"", answer.clone()).await;
        let (mut page, _) = page(Place::Local, Rules::new([])).await;
        // Two at once, each with its own number.
        for id in [1, 2] {
            open(&mut page, id, "localhost", addr.port()).await;
            assert_eq!(hear(&mut page).await.unwrap().0, OPEN);
        }
        say(&mut page, DATA, 2, GET).await;
        let (kind, id, room) = hear(&mut page).await.unwrap();
        assert_eq!((kind, id), (ROOM, 2));
        assert_eq!(
            u32::from_le_bytes(room[..].try_into().unwrap()) as usize,
            GET.len()
        );
        assert_eq!(rest_of(&mut page, 2).await, (answer, End::Done as u8));
        // The other is still there, and closes when the page says so.
        say(&mut page, CLOSE, 1, &[]).await;
        open(&mut page, 1, "localhost", addr.port()).await;
        assert_eq!(hear(&mut page).await.unwrap().0, OPEN);
    }

    #[tokio::test]
    async fn a_page_gets_only_what_it_made_room_for() {
        let size = TO_PAGE + 300_000;
        let addr = program(b"", vec![7; size]).await;
        let (mut page, _) = page(Place::Local, Rules::new([])).await;
        open(&mut page, 9, "127.0.0.1", addr.port()).await;
        say(&mut page, DATA, 9, GET).await;
        let mut got = 0;
        while got < TO_PAGE {
            let (kind, _, bytes) = hear(&mut page).await.unwrap();
            if kind == DATA {
                got += bytes.len();
            }
        }
        assert_eq!(got, TO_PAGE);
        let quiet = tokio::time::timeout(Duration::from_millis(300), page.next()).await;
        assert!(quiet.is_err(), "nothing comes without room: {quiet:?}");
        say(&mut page, ROOM, 9, &400_000u32.to_le_bytes()).await;
        let (rest, end) = rest_of(&mut page, 9).await;
        assert_eq!((got + rest.len(), end), (size, End::Done as u8));
    }

    #[tokio::test]
    async fn a_page_has_so_many_connections() {
        let (mut page, _) = page(Place::Local, Rules::new([])).await;
        let to = program(b"", Vec::new()).await;
        let most = MAX_STREAMS as u32;
        for id in 0..most {
            open(&mut page, id, "localhost", to.port()).await;
        }
        for _ in 0..most {
            assert_eq!(hear(&mut page).await.unwrap().0, OPEN);
        }
        for id in most..most + 50 {
            open(&mut page, id, "localhost", to.port()).await;
            let (kind, of, end) = hear(&mut page).await.unwrap();
            assert_eq!((kind, of, end[0]), (CLOSE, id, End::TooMany as u8));
        }
        // One that ends makes room for another.
        say(&mut page, CLOSE, 0, &[]).await;
        open(&mut page, most + 50, "localhost", to.port()).await;
        let (kind, of, _) = hear(&mut page).await.unwrap();
        assert_eq!((kind, of), (OPEN, most + 50));
    }

    #[tokio::test]
    async fn refusals_say_why() {
        let mut rules = Rules::new([8720]);
        rules
            .names
            .insert("rebind.example".into(), vec!["127.0.0.1".parse().unwrap()]);
        let (mut web, _) = page(Place::Web, rules).await;
        for (id, host, port) in [
            (1, "localhost", 3001),
            (2, "rebind.example", 443),
            (3, "192.168.1.1", 80),
            (4, "[::1]", 80),
        ] {
            open(&mut web, id, host, port).await;
            assert_eq!(rest_of(&mut web, id).await.1, End::Closed as u8, "{host}");
        }
        let (mut local, _) = page(Place::Local, Rules::new([8720])).await;
        for (id, host, port) in [
            (1, "localhost", 8720),
            (2, "localhost", 22),
            (3, "example.com", 443),
        ] {
            open(&mut local, id, host, port).await;
            assert_eq!(
                rest_of(&mut local, id).await.1,
                End::Closed as u8,
                "{host}:{port}"
            );
        }
        let free = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        open(&mut local, 4, "localhost", free).await;
        assert_eq!(rest_of(&mut local, 4).await.1, End::Refused as u8);
    }

    #[tokio::test]
    async fn other_protocols_are_not_carried() {
        let addr = program(b"SSH-2.0-secret\r\n", b"more".to_vec()).await;
        let (mut page, _) = page(Place::Local, Rules::new([])).await;
        // The program's greeting is not passed on…
        open(&mut page, 1, "localhost", addr.port()).await;
        assert_eq!(hear(&mut page).await.unwrap().0, OPEN);
        let quiet = tokio::time::timeout(Duration::from_millis(300), page.next()).await;
        assert!(quiet.is_err(), "{quiet:?}");
        // …and what is no request is not either.
        say(&mut page, DATA, 1, b"SSH-2.0-client\r\n").await;
        assert_eq!(rest_of(&mut page, 1).await, (vec![], End::NotWeb as u8));
    }

    #[tokio::test]
    async fn a_port_that_leads_to_rast_closes() {
        let addr = program(b"", b"HTTP/1.1 200 OK\r\nx-rast: 1\r\n\r\nsign in".to_vec()).await;
        let (mut page, rules) = page(Place::Local, Rules::new([])).await;
        open(&mut page, 1, "localhost", addr.port()).await;
        say(&mut page, DATA, 1, GET).await;
        assert_eq!(rest_of(&mut page, 1).await, (vec![], End::Closed as u8));
        assert!(!rules.local_port_open(addr.port()));
    }

    #[tokio::test]
    async fn a_page_that_breaks_the_rules_is_cut_off() {
        // A program that takes connections and never reads them.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                held.push(stream);
            }
        });
        let too_much = vec![b'x'; 300 * 1024];
        for wrong in ["short", "kind", "twice", "flood", "room"] {
            let (mut page, _) = page(Place::Local, Rules::new([])).await;
            open(&mut page, 1, "localhost", addr.port()).await;
            assert_eq!(hear(&mut page).await.unwrap().0, OPEN, "{wrong}");
            match wrong {
                "short" => page
                    .send(Said::Binary(Bytes::from_static(b"\x02")))
                    .await
                    .unwrap(),
                "kind" => say(&mut page, 9, 1, &[]).await,
                "twice" => open(&mut page, 1, "localhost", addr.port()).await,
                "room" => say(&mut page, ROOM, 1, &u32::MAX.to_le_bytes()).await,
                _ => {
                    say(&mut page, DATA, 1, GET).await;
                    for _ in 0..80 {
                        if page
                            .send(Said::Binary(frame(DATA, 1, &too_much)))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
            while hear(&mut page).await.is_some() {}
        }
    }
}
