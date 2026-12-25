//! Where a connection may go.
//!
//! The window has two addresses of its own, one for websites and one for
//! this server's localhost, and each has a relay with rules of its own:
//!
//! - [`Place::Web`]: public addresses only. This server itself, the networks
//!   it is on, and every private, shared or special range stay closed,
//!   whatever name leads there. A name is looked up once, and the connection
//!   goes to an address that was checked.
//! - [`Place::Local`]: this server's localhost only, for administrators.
//!   RAST's own ports, SSH, mail, databases, queues, debuggers and the
//!   container and cluster programs stay closed.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::RwLock;
use std::time::Duration;

use futures_util::StreamExt as _;
use futures_util::stream::FuturesUnordered;
use tokio::net::TcpStream;
use tokio::time::timeout;

/// Looking a name up takes at most this long…
const LOOK_UP: Duration = Duration::from_secs(10);
/// …and connecting to one address this long.
const CONNECT: Duration = Duration::from_secs(12);
/// The next address is tried when the one before has not answered by then
/// (a server without IPv6 has names with IPv6 addresses to go through).
const NEXT_ADDRESS: Duration = Duration::from_millis(250);

/// Which of the window's two addresses a relay serves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    Web,
    Local,
}

/// Why a connection did not open, or how it ended. The numbers are part of
/// the protocol (`PROTOCOL.md`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum End {
    /// The other side finished.
    Done = 0,
    /// The connection broke off.
    Broken = 1,
    /// No such name.
    NoName = 2,
    /// Nothing answers there.
    Refused = 3,
    /// No answer in time.
    TooSlow = 4,
    /// The rules keep it closed.
    Closed = 5,
    /// Too many connections at once.
    TooMany = 6,
    /// It is not something a browser says.
    NotWeb = 7,
}

/// Ports browsers never open (the Fetch standard's "bad ports").
const NEVER: &[u16] = &[
    0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
    102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427,
    465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990,
    993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
    6668, 6669, 6679, 6697, 10080,
];

/// Programs of this server that are no website to open: databases and
/// queues, remote screens, printing, debuggers, and the container and
/// cluster programs' control ports.
const NOT_FOR_BROWSING: &[u16] = &[
    445, 631, 873, 1433, 1434, 1521, 1883, 2181, 2375, 2376, 2377, 2379, 2380, 3306, 3389, 4369,
    5432, 5433, 5672, 5900, 5901, 5984, 5985, 5986, 6379, 6380, 6443, 7199, 7474, 7687, 9042, 9092,
    9160, 9200, 9222, 9229, 9230, 9300, 10250, 10255, 10256, 11211, 15432, 16379, 25672, 26257,
    26379, 27017, 27018, 27019, 28015, 28017, 33060, 50000,
];

/// Whether `host` is this server's localhost by name, as the address bar
/// writes it. A public name that leads to 127.0.0.1 is not.
pub fn is_localhost(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "127.0.0.1"
        || is_v6_loopback(&host)
}

fn is_v6_loopback(host: &str) -> bool {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<Ipv6Addr>()
        .is_ok_and(|ip| ip == Ipv6Addr::LOCALHOST)
}

/// Whether an address is on the public internet: out of every range that is
/// private, shared, for one link, for documentation or otherwise special.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_public_v4(ip),
        IpAddr::V6(ip) => is_public_v6(ip),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..128).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..32).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    // The same place under another name: judged by the address inside.
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        let [.., a, b, c, d] = ip.octets();
        return is_public_v4(Ipv4Addr::new(a, b, c, d));
    }
    // Only global unicast, without its special blocks: 2001::/23 (Teredo
    // and others), 2001:db8::/32, 2002::/16 (6to4), 3fff::/20.
    (0x2000..0x4000).contains(&s[0])
        && !(s[0] == 0x2001 && s[1] < 0x200)
        && !(s[0] == 0x2001 && s[1] == 0xdb8)
        && s[0] != 0x2002
        && !(s[0] == 0x3fff && s[1] < 0x1000)
}

/// A network this server is on directly: its neighbours are the owner's
/// own devices, also where their addresses are public (IPv6 at home).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Network {
    base: u128,
    mask: u128,
    v4: bool,
}

impl Network {
    fn holds(&self, ip: IpAddr) -> bool {
        match ip {
            IpAddr::V4(ip) => self.v4 && u128::from(u32::from(ip)) & self.mask == self.base,
            IpAddr::V6(ip) => !self.v4 && u128::from(ip) & self.mask == self.base,
        }
    }
}

/// The networks in `/proc/net/route` that need no gateway.
fn networks_v4(table: &str) -> Vec<Network> {
    table
        .lines()
        .skip(1)
        .filter_map(|line| {
            let field: Vec<&str> = line.split_whitespace().collect();
            let number = |at: usize| u32::from_str_radix(field.get(at)?, 16).ok();
            let (base, gateway, mask) = (number(1)?, number(2)?, number(7)?);
            // The table keeps addresses as they are in memory.
            let read = |raw: u32| u128::from(u32::from_be_bytes(raw.to_ne_bytes()));
            (gateway == 0 && mask != 0).then(|| Network {
                base: read(base),
                mask: read(mask),
                v4: true,
            })
        })
        .collect()
}

/// The same in `/proc/net/ipv6_route`.
fn networks_v6(table: &str) -> Vec<Network> {
    table
        .lines()
        .filter_map(|line| {
            let field: Vec<&str> = line.split_whitespace().collect();
            let base = u128::from_str_radix(field.first()?, 16).ok()?;
            let bits = u32::from_str_radix(field.get(1)?, 16).ok()?;
            let gateway = u128::from_str_radix(field.get(4)?, 16).ok()?;
            (gateway == 0 && (1..=128).contains(&bits)).then(|| {
                let mask = u128::MAX << (128 - bits);
                Network {
                    base: base & mask,
                    mask,
                    v4: false,
                }
            })
        })
        .collect()
}

/// Whether an address is this server's own, or a neighbour's on one of its
/// networks. When the system does not say, it counts as one.
fn is_near(ip: IpAddr) -> bool {
    let (path, parse): (_, fn(&str) -> Vec<Network>) = match ip {
        IpAddr::V4(_) => ("/proc/net/route", networks_v4),
        IpAddr::V6(_) => ("/proc/net/ipv6_route", networks_v6),
    };
    let table = match std::fs::read_to_string(path) {
        Ok(table) => table,
        // A system without IPv6 has no table, and no way there either.
        Err(e) if ip.is_ipv6() && e.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    parse(&table).iter().any(|network| network.holds(ip)) || is_own(ip)
}

/// Whether an address is this server's own: the way to it starts there.
/// Asking sends nothing.
fn is_own(ip: IpAddr) -> bool {
    let any: SocketAddr = match ip {
        IpAddr::V4(_) => (Ipv4Addr::UNSPECIFIED, 0).into(),
        IpAddr::V6(_) => (Ipv6Addr::UNSPECIFIED, 0).into(),
    };
    std::net::UdpSocket::bind(any)
        .and_then(|socket| {
            socket.connect((ip, 443))?;
            socket.local_addr()
        })
        .is_ok_and(|from| from.ip() == ip)
}

#[derive(Default)]
pub struct Rules {
    /// Ports that are RAST's own: those RAST names, and those that turned
    /// out to lead to it (a web server in front of it).
    rasts: RwLock<HashSet<u16>>,
    /// The name people open RAST at: nobody is to sign in to RAST in here,
    /// beside the websites.
    rasts_name: Option<String>,
    /// Tests stand in for the name service with these.
    #[cfg(test)]
    pub names: std::collections::HashMap<String, Vec<IpAddr>>,
}

impl Rules {
    pub fn new(rasts: impl IntoIterator<Item = u16>) -> Self {
        Self {
            rasts: RwLock::new(rasts.into_iter().collect()),
            rasts_name: None,
            #[cfg(test)]
            names: Default::default(),
        }
    }

    pub fn without(self, rasts_name: Option<String>) -> Self {
        Self { rasts_name, ..self }
    }

    /// This port of localhost leads to RAST: closed from now on.
    pub fn leads_to_rast(&self, port: u16) {
        self.rasts
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(port);
    }

    /// Whether a port of this server's localhost may be opened.
    pub fn local_port_open(&self, port: u16) -> bool {
        !NEVER.contains(&port)
            && !NOT_FOR_BROWSING.contains(&port)
            && !self
                .rasts
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&port)
    }

    /// The addresses a connection may go to.
    async fn addresses(&self, place: Place, host: &str, port: u16) -> Result<Vec<SocketAddr>, End> {
        match place {
            Place::Local => {
                if !is_localhost(host) || !self.local_port_open(port) {
                    return Err(End::Closed);
                }
                // Development servers listen on one or the other.
                let both: [IpAddr; 2] = [Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()];
                Ok(both.into_iter().map(|ip| (ip, port).into()).collect())
            }
            Place::Web => {
                let name = host.trim_end_matches('.');
                let rasts = |own: &String| own.eq_ignore_ascii_case(name);
                if NEVER.contains(&port)
                    || is_localhost(host)
                    || self.rasts_name.as_ref().is_some_and(rasts)
                {
                    return Err(End::Closed);
                }
                let found = self.look_up(host, port).await?;
                let open: Vec<SocketAddr> = found
                    .into_iter()
                    .filter(|to| is_public(to.ip()) && !is_near(to.ip()))
                    .take(8)
                    .collect();
                match open.is_empty() {
                    true => Err(End::Closed),
                    false => Ok(open),
                }
            }
        }
    }

    async fn look_up(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, End> {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        if let Ok(ip) = bare.parse::<IpAddr>() {
            return Ok(vec![(ip, port).into()]);
        }
        let good = !host.is_empty()
            && host.len() <= 253
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
        if !good {
            return Err(End::NoName);
        }
        #[cfg(test)]
        if let Some(ips) = self.names.get(host) {
            return Ok(ips.iter().map(|ip| (*ip, port).into()).collect());
        }
        match timeout(LOOK_UP, tokio::net::lookup_host((host, port))).await {
            Err(_) => Err(End::TooSlow),
            Ok(Err(_)) => Err(End::NoName),
            Ok(Ok(found)) => {
                let found: Vec<SocketAddr> = found.collect();
                match found.is_empty() {
                    true => Err(End::NoName),
                    false => Ok(found),
                }
            }
        }
    }

    /// Open a connection the rules allow.
    pub async fn connect(&self, place: Place, host: &str, port: u16) -> Result<TcpStream, End> {
        let addresses = self.addresses(place, host, port).await?;
        let mut waiting = addresses.into_iter();
        let mut trying = FuturesUnordered::new();
        let mut last = End::Refused;
        loop {
            if let Some(to) = waiting.next() {
                trying.push(connect_to(to));
            } else if trying.is_empty() {
                return Err(last);
            }
            loop {
                let next = match waiting.len() {
                    0 => trying.next().await,
                    _ => match timeout(NEXT_ADDRESS, trying.next()).await {
                        Ok(done) => done,
                        Err(_) => break, // the next address joins in
                    },
                };
                match next {
                    Some(Ok(stream)) => return Ok(stream),
                    Some(Err(end)) => last = end,
                    None => break,
                }
            }
        }
    }
}

async fn connect_to(to: SocketAddr) -> Result<TcpStream, End> {
    match timeout(CONNECT, TcpStream::connect(to)).await {
        Err(_) => Err(End::TooSlow),
        Ok(Err(_)) => Err(End::Refused),
        Ok(Ok(stream)) => {
            let _ = stream.set_nodelay(true);
            Ok(stream)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_public_internet_is_public() {
        for ip in [
            "1.1.1.1",
            "8.8.8.8",
            "100.63.255.255",
            "100.128.0.1",
            "172.15.0.1",
            "172.32.0.1",
            "192.0.1.1",
            "198.17.0.1",
            "223.255.255.255",
            "2606:4700:4700::1111",
            "2a00:1450:4001:80b::200e",
            "2001:200::1",
            "2001:4860:4860::8888",
            "::ffff:1.1.1.1",
            "64:ff9b::101:101",
        ] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "100.64.0.1",
            "100.100.100.100",
            "100.127.255.255",
            "127.0.0.1",
            "127.9.9.9",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.8",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.255",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::127.0.0.1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::7f00:1",
            "64:ff9b::a00:1",
            "64:ff9b:1::1",
            "100::1",
            "2001::1",
            "2001:10::1",
            "2001:db8::1",
            "2002:7f00:1::1",
            "3fff::1",
            "fc00::1",
            "fd7a:115c:a1e0::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn neighbours_are_read_from_the_routes() {
        // 192.168.1.0/24 and 203.0.114.0/28 on this link, and a way out.
        let four = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n\
                    eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
                    eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n\
                    eth0\t007200CB\t00000000\t0001\t0\t0\t100\tF0FFFFFF\t0\t0\t0\n";
        let networks = networks_v4(four);
        assert_eq!(networks.len(), 2);
        let near = |ip: &str| networks.iter().any(|n| n.holds(ip.parse().unwrap()));
        assert!(near("192.168.1.77"));
        assert!(near("203.0.114.9"));
        assert!(!near("203.0.114.16"));
        assert!(!near("1.1.1.1"));
        assert!(!near("2606:4700:4700::1111"));

        // 2606:1:2:3::/64 on this link, and a way out through fe80::1.
        let six = "26060001000200030000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001     eth0\n\
                   00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003     eth0\n\
                   00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200200       lo\n";
        let networks = networks_v6(six);
        assert_eq!(networks.len(), 1);
        assert!(networks[0].holds("2606:1:2:3::99".parse().unwrap()));
        assert!(!networks[0].holds("2606:1:2:4::99".parse().unwrap()));
    }

    #[test]
    fn this_servers_own_addresses_are_near() {
        assert!(is_near("127.0.0.1".parse().unwrap()));
        assert!(is_own("127.0.0.1".parse().unwrap()));
        assert!(!is_own("192.0.2.77".parse().unwrap()));
    }

    #[test]
    fn localhost_is_a_name_not_a_place() {
        for host in [
            "localhost",
            "LocalHost",
            "app.localhost",
            "127.0.0.1",
            "[::1]",
            "::1",
            "localhost.",
        ] {
            assert!(is_localhost(host), "{host}");
        }
        for host in [
            "localhost.example.com",
            "127.0.0.1.nip.io",
            "127.0.0.2",
            "0.0.0.0",
            "10.0.0.1",
            "",
        ] {
            assert!(!is_localhost(host), "{host}");
        }
    }

    #[test]
    fn rasts_ports_and_the_servers_own_programs_stay_closed() {
        let rules = Rules::new([8720, 8722]);
        for port in [3000, 3001, 4200, 5173, 8000, 8080, 8888, 80, 443] {
            assert!(rules.local_port_open(port), "{port}");
        }
        for port in [
            0, 22, 25, 53, 631, 2375, 3306, 5432, 6379, 8720, 8722, 9229, 27017, 33060,
        ] {
            assert!(!rules.local_port_open(port), "{port}");
        }
        assert!(rules.local_port_open(8721));
        rules.leads_to_rast(8721);
        assert!(!rules.local_port_open(8721));
    }

    async fn asked(rules: &Rules, place: Place, host: &str, port: u16) -> Result<usize, End> {
        rules
            .addresses(place, host, port)
            .await
            .map(|all| all.len())
    }

    #[tokio::test]
    async fn websites_reach_neither_this_server_nor_its_networks() {
        let rules = Rules::new([]).without(Some("rast.example.com".into()));
        for own in ["rast.example.com", "RAST.example.com."] {
            let refused = rules.connect(Place::Web, own, 443).await;
            assert_eq!(refused.err(), Some(End::Closed), "{own}");
        }
        let mut rules = Rules::new([8720]);
        let ip = |text: &str| text.parse::<IpAddr>().unwrap();
        rules
            .names
            .insert("rebind.example".into(), vec![ip("127.0.0.1")]);
        rules.names.insert(
            "lan.example".into(),
            vec![ip("192.168.1.20"), ip("fd00::20")],
        );
        rules
            .names
            .insert("meta.example".into(), vec![ip("169.254.169.254")]);
        rules
            .names
            .insert("mapped.example".into(), vec![ip("::ffff:127.0.0.1")]);
        rules
            .names
            .insert("mixed.example".into(), vec![ip("10.0.0.9"), ip("1.1.1.1")]);
        for host in [
            "localhost",
            "app.localhost",
            "127.0.0.1",
            "[::1]",
            "0.0.0.0",
            "192.168.1.1",
            "100.100.100.100",
            "rebind.example",
            "lan.example",
            "meta.example",
            "mapped.example",
        ] {
            assert_eq!(
                asked(&rules, Place::Web, host, 443).await,
                Err(End::Closed),
                "{host}"
            );
        }
        // Only the public one of its addresses is used.
        assert_eq!(asked(&rules, Place::Web, "mixed.example", 443).await, Ok(1));
        // Ports browsers never open.
        assert_eq!(
            asked(&rules, Place::Web, "mixed.example", 22).await,
            Err(End::Closed)
        );
        assert_eq!(
            asked(&rules, Place::Web, "mixed.example", 25).await,
            Err(End::Closed)
        );
        for host in ["", "a b", "a/b", "ex\u{e4}mple", "%31"] {
            assert_eq!(
                asked(&rules, Place::Web, host, 443).await,
                Err(End::NoName),
                "{host:?}"
            );
        }
    }

    #[tokio::test]
    async fn localhost_pages_reach_localhost_alone() {
        let rules = Rules::new([8720]);
        assert_eq!(asked(&rules, Place::Local, "localhost", 3001).await, Ok(2));
        for (host, port) in [
            ("localhost", 8720),
            ("127.0.0.1", 22),
            ("localhost", 3306),
            ("127.0.0.2", 3001),
            ("0.0.0.0", 3001),
            ("192.168.1.1", 80),
            ("example.com", 443),
        ] {
            assert_eq!(
                asked(&rules, Place::Local, host, port).await,
                Err(End::Closed),
                "{host}:{port}"
            );
        }
    }

    #[tokio::test]
    async fn a_program_on_either_localhost_address_answers() {
        let rules = Rules::new([]);
        for bind in ["127.0.0.1:0", "[::1]:0"] {
            let Ok(listener) = tokio::net::TcpListener::bind(bind).await else {
                continue; // no IPv6 here
            };
            let port = listener.local_addr().unwrap().port();
            let stream = rules
                .connect(Place::Local, "localhost", port)
                .await
                .unwrap();
            assert_eq!(stream.peer_addr().unwrap().port(), port);
        }
        // A port nobody listens on.
        let free = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        assert_eq!(
            rules
                .connect(Place::Local, "localhost", free)
                .await
                .unwrap_err(),
            End::Refused
        );
    }
}
