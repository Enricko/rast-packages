//! The web pages on this server's localhost: which ports listen, read from
//! the system's own table, and which of them answer as a website does. The
//! window's Local list shows them to administrators.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio::task::JoinSet;

use crate::rules::{Place, Rules};

/// A port gets this long to answer.
const ANSWER: Duration = Duration::from_secs(2);
/// As much of an answer is read, to find the page's title.
const READ_MAX: usize = 64 * 1024;
/// Pages asked of one port, one leading to the next.
const HOPS: usize = 4;
/// A page is asked for its title again after this long…
const PAGE_AGAIN: Duration = Duration::from_secs(300);
/// …and a port that answered otherwise after this, each time twice as long
/// as before (it may still be starting, or speak something else for good).
const OTHER_AGAIN: Duration = Duration::from_secs(20);
/// Ports asked at once.
const AT_ONCE: usize = 16;

/// A page on localhost.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Page {
    pub port: u16,
    /// Its title, when it says one.
    pub title: Option<String>,
}

/// A listening socket: a program that starts again gets another number.
type Socket = (u16, u64);

/// What a port said when it was asked last.
struct Asked {
    at: Instant,
    page: Option<Page>,
    /// Times in a row that it had no page to give.
    silent: u32,
}

impl Asked {
    fn is_due(&self) -> bool {
        let again = match self.page {
            Some(_) => PAGE_AGAIN,
            None => OTHER_AGAIN * 2u32.pow(self.silent.min(6)),
        };
        self.at.elapsed() >= again
    }
}

#[derive(Default)]
pub struct Ports {
    known: Mutex<HashMap<Socket, Asked>>,
}

impl Ports {
    /// The pages that answer now, by port.
    pub async fn pages(&self, rules: &Arc<Rules>) -> Vec<Page> {
        let mut known = self.known.lock().await; // one look at a time
        let mut listening = Vec::new();
        for table in ["/proc/net/tcp", "/proc/net/tcp6"] {
            if let Ok(text) = tokio::fs::read_to_string(table).await {
                listening.extend(listening_on_localhost(&text));
            }
        }
        listening.retain(|(port, _)| rules.local_port_open(*port));
        listening.sort_unstable();
        // On both 127.0.0.1 and ::1: the same program.
        listening.dedup_by_key(|(port, _)| *port);
        known.retain(|socket, _| listening.contains(socket));
        let mut asking = JoinSet::new();
        let mut new = listening
            .iter()
            .filter(|socket| known.get(socket).is_none_or(Asked::is_due))
            .copied()
            .collect::<Vec<_>>()
            .into_iter();
        loop {
            while asking.len() < AT_ONCE {
                let Some(socket) = new.next() else { break };
                let rules = rules.clone();
                asking.spawn(async move { (socket, ask(&rules, socket.0).await) });
            }
            match asking.join_next().await {
                Some(Ok((socket, page))) => {
                    let silent = match (&page, known.get(&socket)) {
                        (None, Some(before)) => before.silent + 1,
                        _ => 0,
                    };
                    let at = Instant::now();
                    known.insert(socket, Asked { at, page, silent });
                }
                Some(Err(_)) => {}
                None => break,
            }
        }
        // A port that turned out to be RAST's closed meanwhile.
        known.retain(|(port, _), _| rules.local_port_open(*port));
        let mut pages: Vec<Page> = known
            .values()
            .filter_map(|asked| asked.page.clone())
            .collect();
        pages.sort_by_key(|page| page.port);
        pages
    }
}

/// The ports that listen on localhost (or on every address), with their
/// sockets' numbers, from `/proc/net/tcp` or `/proc/net/tcp6`.
fn listening_on_localhost(table: &str) -> Vec<Socket> {
    const LOCAL: &[&str] = &[
        "00000000",
        "0100007F",
        "00000000000000000000000000000000",
        "00000000000000000000000001000000",
        "0000000000000000FFFF00000100007F",
    ];
    table
        .lines()
        .skip(1)
        .filter_map(|line| {
            let field: Vec<&str> = line.split_whitespace().collect();
            let (address, port) = field.get(1)?.split_once(':')?;
            if field.get(3) != Some(&"0A") || !LOCAL.contains(&address) {
                return None;
            }
            Some((
                u16::from_str_radix(port, 16).ok()?,
                field.get(9)?.parse().ok()?,
            ))
        })
        .collect()
}

/// Ask a port for its page, and follow where it leads on the same port (a
/// sign-in page, say), for the name people know it by.
async fn ask(rules: &Rules, port: u16) -> Option<Page> {
    let answer = tokio::time::timeout(ANSWER, async {
        let mut path = "/".to_string();
        let mut bytes = Vec::new();
        for _ in 0..HOPS {
            let stream = rules.connect(Place::Local, "localhost", port).await.ok()?;
            bytes = read_page(stream, port, &path).await?;
            match leads_to(&String::from_utf8_lossy(&bytes), port) {
                Some(next) if !crate::relay::from_rast(&bytes) => path = next,
                _ => break,
            }
        }
        Some(bytes)
    });
    let bytes = answer.await.ok()??;
    if crate::relay::from_rast(&bytes) {
        rules.leads_to_rast(port);
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    is_page(&text).then(|| Page {
        port,
        // A page that only leads on is named after its way, not itself.
        title: title(&text).filter(|_| !(300..400).contains(&status(&text))),
    })
}

/// The path on the same port that an answer leads to.
fn leads_to(answer: &str, port: u16) -> Option<String> {
    if !(300..400).contains(&status(answer)) {
        return None;
    }
    let to = header(answer, "location")?;
    let path = ["localhost", "127.0.0.1", "[::1]"]
        .iter()
        .find_map(|host| to.strip_prefix(&format!("http://{host}:{port}")))
        .unwrap_or(to);
    let plain = path.bytes().all(|byte| byte.is_ascii_graphic());
    (plain && path.starts_with('/') && !path.starts_with("//")).then(|| path.to_string())
}

async fn read_page(mut stream: TcpStream, port: u16, path: &str) -> Option<Vec<u8>> {
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nUser-Agent: RAST Browser\r\nAccept: text/html,*/*;q=0.5\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await.ok()?;
    let mut bytes = Vec::new();
    let mut buffer = [0; 8 * 1024];
    while bytes.len() < READ_MAX {
        match stream.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(read) => bytes.extend_from_slice(&buffer[..read]),
        }
        if find(&bytes, b"</title>").is_some() {
            break;
        }
    }
    Some(bytes)
}

fn status(answer: &str) -> u16 {
    answer
        .strip_prefix("HTTP/1.")
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|status| status.parse().ok())
        .unwrap_or(0)
}

fn header<'a>(answer: &'a str, wanted: &str) -> Option<&'a str> {
    let head = answer.split("\r\n\r\n").next().unwrap_or_default();
    head.lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case(wanted))
        .map(|(_, value)| value.trim())
}

fn find(bytes: &[u8], what: &[u8]) -> Option<usize> {
    bytes
        .windows(what.len())
        .position(|part| part.eq_ignore_ascii_case(what))
}

/// Whether an answer is a website's: a page, a way to one, or a sign-in.
fn is_page(answer: &str) -> bool {
    let html = header(answer, "content-type")
        .is_some_and(|value| value.to_ascii_lowercase().starts_with("text/html"));
    match status(answer) {
        200..=299 | 401 | 403 => html,
        301 | 302 | 303 | 307 | 308 => true,
        _ => false,
    }
}

/// The page's title, on one line.
fn title(answer: &str) -> Option<String> {
    let start = find(answer.as_bytes(), b"<title")?;
    let start = start + answer[start..].find('>')? + 1;
    let end = start + find(&answer.as_bytes()[start..], b"</title>")?;
    let text = answer
        .get(start..end)?
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&");
    let words: Vec<&str> = text.split_whitespace().collect();
    let line: String = words
        .join(" ")
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    (!line.is_empty()).then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_leads_on_within_its_own_port() {
        let to = |location: &str| {
            leads_to(
                &format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\n\r\n"),
                3000,
            )
        };
        assert_eq!(to("/login").as_deref(), Some("/login"));
        assert_eq!(to("http://localhost:3000/a?b=c").as_deref(), Some("/a?b=c"));
        assert_eq!(to("http://127.0.0.1:3000/").as_deref(), Some("/"));
        for elsewhere in [
            "http://localhost:3001/",
            "http://localhost:30001/",
            "https://example.com/",
            "//example.com/",
            "login",
            "/a b",
        ] {
            assert_eq!(to(elsewhere), None, "{elsewhere}");
        }
        assert_eq!(
            leads_to("HTTP/1.1 200 OK\r\nLocation: /x\r\n\r\n", 3000),
            None
        );
    }

    #[test]
    fn listening_ports_are_read_from_the_systems_table() {
        let four = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
            0: 0100007F:0BB9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 101 1 0 100 0 0 10 0\n\
            1: 00000000:1F9A 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 102 1 0 100 0 0 10 0\n\
            2: 0100007F:0BBA 0100007F:C000 01 00000000:00000000 00:00000000 00000000  1000        0 103 1 0 100 0 0 10 0\n\
            3: 1850646A:0C08 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 104 1 0 100 0 0 10 0\n\
            4: 3500007F:0035 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 105 1 0 100 0 0 10 0\n";
        assert_eq!(listening_on_localhost(four), [(3001, 101), (8090, 102)]);
        let six = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
            0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 201 1 0\n\
            1: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 202 1 0\n\
            2: 5C117AFD0000E0A100000000195028B8:1F93 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 203 1 0\n";
        assert_eq!(listening_on_localhost(six), [(5173, 201), (80, 202)]);
    }

    #[test]
    fn pages_are_told_from_other_answers() {
        let page = |status: &str, kind: &str| {
            is_page(&format!(
                "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\n\r\nx"
            ))
        };
        assert!(page("200 OK", "text/html; charset=utf-8"));
        assert!(page("401 Unauthorized", "text/html"));
        assert!(page("302 Found", "text/plain"));
        assert!(!page("200 OK", "application/json"));
        assert!(!page("404 Not Found", "text/html"));
        assert!(!page("500 Oops", "text/html"));
        assert!(!is_page("SSH-2.0-x\r\n"));
        assert!(!is_page(""));
    }

    #[test]
    fn titles_are_one_clean_line() {
        assert_eq!(
            title("<html><title>\n  Shop &amp; more\n</title>").as_deref(),
            Some("Shop & more")
        );
        assert_eq!(
            title("<TITLE data-x=\"1\">Vite</TITLE>").as_deref(),
            Some("Vite")
        );
        assert_eq!(title("<title></title>"), None);
        assert_eq!(title("<title>unfinished"), None);
        assert_eq!(
            title(&format!("<title>{}</title>", "é".repeat(200)))
                .unwrap()
                .chars()
                .count(),
            80
        );
    }

    async fn program(answer: &'static str) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buffer = [0; 1024];
                let _ = stream.read(&mut buffer).await;
                let _ = stream.write_all(answer.as_bytes()).await;
            }
        });
        port
    }

    #[tokio::test]
    async fn the_list_has_pages_and_leaves_rast_out() {
        let page =
            program("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<title>My shop</title>")
                .await;
        let api =
            program("HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\n\r\n{}").await;
        let rast = program(
            "HTTP/1.1 200 OK\r\nX-Rast: 1\r\nContent-Type: text/html\r\n\r\n<title>RAST</title>",
        )
        .await;
        let rules = Arc::new(Rules::new([]));
        let ports = Ports::default();
        let pages = ports.pages(&rules).await;
        let one = |port: u16| pages.iter().find(|it| it.port == port).cloned();
        assert_eq!(
            one(page),
            Some(Page {
                port: page,
                title: Some("My shop".into())
            })
        );
        assert_eq!(one(api), None);
        assert_eq!(one(rast), None);
        assert!(!rules.local_port_open(rast));
    }
}
