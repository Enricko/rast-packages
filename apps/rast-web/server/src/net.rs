//! The web as the window reaches it: public addresses only, each account's
//! own cookies, and limits on time and size.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt as _;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use url::Url;

/// The browser name pages see: an ordinary Firefox on Linux, so sites send
/// their regular pages (RAST Web runs no JavaScript, like a browser with it
/// turned off).
pub const USER_AGENT: &str =
    "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";

/// At most this much of one page or file.
pub const MAX_BYTES: usize = 32 * 1024 * 1024;

/// Why a page could not be had (shown to the person as is).
#[derive(Debug, PartialEq, Eq)]
pub struct Refused(pub String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub const PRIVATE: &str =
    "RAST Web opens public web addresses; this one is on this server or a private network.";

/// Whether an address is on the public internet (never this server, the
/// private network, or a reserved range).
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || a == 0
                || a >= 240
                || (a == 100 && (64..128).contains(&b))
                || (a == 198 && (b == 18 || b == 19))
                || (a == 192 && b == 0 && c == 0))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let first = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || (first == 0x2001 && v6.segments()[1] == 0x0db8)
                || first == 0x0064
                || first == 0x2002)
        }
    }
}

/// Ports pages may use: the web's own and the unprivileged ones.
pub fn port_allowed(port: u16) -> bool {
    port == 80 || port == 443 || port >= 1024
}

/// Checks an address before it is asked for (and every redirect): http or
/// https, an allowed port, and no private address written as a number.
/// Names are checked when they are looked up ([`PublicOnly`]).
pub fn check_url(url: &Url) -> Result<(), Refused> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(Refused("RAST Web opens http and https addresses.".into()));
    }
    let port = url.port_or_known_default().unwrap_or(0);
    if !port_allowed(port) {
        return Err(Refused(format!(
            "RAST Web opens ports 80, 443 and from 1024 up; this address uses port {port}."
        )));
    }
    match url.host() {
        Some(url::Host::Ipv4(ip)) if !is_public(IpAddr::V4(ip)) => Err(Refused(PRIVATE.into())),
        Some(url::Host::Ipv6(ip)) if !is_public(IpAddr::V6(ip)) => Err(Refused(PRIVATE.into())),
        Some(url::Host::Domain(name))
            if name.eq_ignore_ascii_case("localhost") || name.ends_with(".localhost") =>
        {
            Err(Refused(PRIVATE.into()))
        }
        None => Err(Refused(
            "That address needs a site name, such as example.com.".into(),
        )),
        _ => Ok(()),
    }
}

/// Looks names up and keeps their public addresses only, so a name that
/// points at the server or the private network is refused (also when it
/// changes between lookups: the connection uses what was checked).
pub struct PublicOnly;

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let host = name.as_str().to_string();
            let found: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .filter(|addr| is_public(addr.ip()))
                .collect();
            if found.is_empty() {
                return Err(
                    Box::new(Refused(PRIVATE.into())) as Box<dyn std::error::Error + Send + Sync>
                );
            }
            Ok(Box::new(found.into_iter()) as Addrs)
        })
    }
}

impl std::error::Error for Refused {}

/// An account's client: its cookies, public addresses only, redirects
/// checked hop by hop.
pub fn client(cookies: Arc<reqwest_cookie_store::CookieStoreMutex>) -> reqwest::Client {
    let redirects = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error(Refused("That page redirects too many times.".into()));
        }
        match check_url(attempt.url()) {
            Ok(()) => attempt.follow(),
            Err(refused) => attempt.error(refused),
        }
    });
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .cookie_provider(cookies)
        .dns_resolver(Arc::new(PublicOnly))
        .redirect(redirects)
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .pool_idle_timeout(Duration::from_secs(60))
        .build()
        .expect("the HTTP client builds")
}

/// What came back for one address.
pub struct Fetched {
    pub url: String,
    pub status: u16,
    pub content_type: String,
    pub disposition: String,
    pub bytes: Vec<u8>,
}

/// Reads a response, at most `max` bytes.
pub async fn read(response: reqwest::Response, max: usize) -> Result<Fetched, Refused> {
    let url = response.url().to_string();
    let status = response.status().as_u16();
    let header = |name: reqwest::header::HeaderName| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let content_type = header(reqwest::header::CONTENT_TYPE);
    let disposition = header(reqwest::header::CONTENT_DISPOSITION);
    if response.content_length().is_some_and(|n| n as usize > max) {
        return Err(Refused(too_big(max)));
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| Refused(describe(&e)))?;
        if bytes.len() + chunk.len() > max {
            return Err(Refused(too_big(max)));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Fetched {
        url,
        status,
        content_type,
        disposition,
        bytes,
    })
}

fn too_big(max: usize) -> String {
    format!("That file is larger than {} MiB.", max / (1024 * 1024))
}

/// A request error in words for the person.
pub fn describe(error: &reqwest::Error) -> String {
    let mut source: Option<&dyn std::error::Error> = Some(error);
    let mut certificate = false;
    while let Some(e) = source {
        if let Some(refused) = e.downcast_ref::<Refused>() {
            return refused.0.clone();
        }
        certificate |= e.to_string().contains("certificate");
        source = e.source();
    }
    if certificate {
        "That site's security certificate is invalid, so RAST Web stopped before opening it. A network that blocks the site often causes this.".into()
    } else if error.is_timeout() {
        "That site took too long to answer. Try again in a moment.".into()
    } else if error.is_connect() {
        "That site is out of reach right now. Check the address, or try again later.".into()
    } else if error.is_redirect() {
        "That page redirects too many times.".into()
    } else {
        format!("That page failed to load ({error}).")
    }
}

/// The address a form sent with GET opens: its fields replace the query.
pub fn with_query(mut url: Url, form: &[(String, String)]) -> Url {
    url.set_query(None);
    if !form.is_empty() {
        url.query_pairs_mut()
            .extend_pairs(form.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    }
    url
}

/// A form's fields as a POST body.
pub fn form_body(form: &[(String, String)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(form.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .finish()
}

/// A file name for a download: the server's, the address's, or "download".
pub fn file_name(disposition: &str, url: &str) -> String {
    let from_header = disposition.split(';').find_map(|part| {
        let part = part.trim();
        if let Some(value) = part.strip_prefix("filename*=") {
            let value = value.trim_matches('"');
            let encoded = value.split_once("''").map_or(value, |(_, v)| v);
            return url::form_urlencoded::parse(format!("x={encoded}").as_bytes())
                .next()
                .map(|(_, v)| v.into_owned());
        }
        part.strip_prefix("filename=")
            .map(|v| v.trim_matches('"').to_string())
    });
    let from_url = || {
        Url::parse(url).ok().and_then(|u| {
            u.path_segments()
                .and_then(|mut s| s.next_back().map(str::to_string))
                .filter(|s| !s.is_empty())
                .map(|s| {
                    url::form_urlencoded::parse(format!("x={s}").as_bytes())
                        .next()
                        .map_or(s, |(_, v)| v.into_owned())
                })
        })
    };
    let name = from_header.or_else(from_url).unwrap_or_default();
    clean_name(&name)
}

/// A name safe for the Downloads folder.
pub fn clean_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').to_string();
    let cleaned: String = cleaned.chars().take(180).collect();
    if cleaned.is_empty() {
        "download".into()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_and_reserved_addresses_are_refused() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.1.1",
            "172.16.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["1.1.1.1", "142.250.1.1", "2606:4700::1111"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn addresses_are_checked_before_they_are_asked_for() {
        let ok = |s: &str| check_url(&Url::parse(s).unwrap()).is_ok();
        assert!(ok("https://en.wikipedia.org/wiki/Rust"));
        assert!(ok("http://example.com:8080/"));
        assert!(!ok("http://127.0.0.1:8720/"));
        assert!(!ok("http://[::1]/"));
        assert!(!ok("http://localhost/"));
        assert!(!ok("http://example.com:22/"));
        assert!(!ok("ftp://example.com/"));
        assert!(!ok("file:///etc/passwd"));
    }

    #[test]
    fn forms_build_their_query_and_body() {
        let form = vec![
            ("q".to_string(), "nvidia stock".to_string()),
            ("x".to_string(), "a&b".to_string()),
        ];
        let url = with_query(
            Url::parse("https://www.bing.com/search?old=1").unwrap(),
            &form,
        );
        assert_eq!(
            url.as_str(),
            "https://www.bing.com/search?q=nvidia+stock&x=a%26b"
        );
        assert_eq!(form_body(&form), "q=nvidia+stock&x=a%26b");
    }

    #[test]
    fn download_names_come_from_the_server_or_the_address() {
        assert_eq!(
            file_name("attachment; filename=\"report.pdf\"", "https://x.org/a"),
            "report.pdf"
        );
        assert_eq!(
            file_name(
                "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
                "https://x.org/a"
            ),
            "résumé.pdf"
        );
        assert_eq!(
            file_name("", "https://x.org/files/My%20Doc.txt"),
            "My Doc.txt"
        );
        assert_eq!(file_name("", "https://x.org/"), "download");
        assert_eq!(
            file_name("attachment; filename=\"../../etc/passwd\"", ""),
            "_.._etc_passwd"
        );
    }
}
