//! SSH tunnels: a database that listens only on its own machine (or on a
//! private network) is reached through an SSH server, as `ssh -L` does.
//!
//! The tunnel's near end is a unix socket in a private folder of the app's
//! data (mode 0700), so only RAST DB Studio's own account can use it. The
//! database driver connects to that socket and still names the real database
//! host, so TLS (verify-full included) checks the right name end to end.
//!
//! The SSH server's key is trusted on first use: the first connection
//! remembers its SHA-256 fingerprint, and from then on a different key is
//! refused until the person forgets the saved one.

use std::{
    fs,
    os::unix::fs::{DirBuilderExt as _, PermissionsExt as _},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use russh::{
    client::{self, AuthResult, Handle},
    keys::{decode_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate},
};
use tokio::{net::UnixListener, sync::Mutex, task::JoinHandle};

use crate::model::SshTunnel;

const SSH_TIMEOUT: Duration = Duration::from_secs(10);

/// What the SSH server's key check saw.
#[derive(Default)]
struct KeySeen {
    fingerprint: Option<String>,
}

struct Client {
    expected: String,
    seen: Arc<StdMutex<KeySeen>>,
}

fn fingerprint(key: &PublicKeyOrCertificate) -> String {
    match key {
        PublicKeyOrCertificate::PublicKey { key, .. } => key.fingerprint(HashAlg::Sha256),
        PublicKeyOrCertificate::Certificate(cert) => cert.public_key().fingerprint(HashAlg::Sha256),
    }
    .to_string()
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let seen = fingerprint(server_public_key);
        let ok = self.expected.is_empty() || self.expected == seen;
        self.seen
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .fingerprint = Some(seen);
        Ok(ok)
    }
}

/// An open SSH session to one SSH server.
struct Session {
    handle: Handle<Client>,
}

/// Where a database's traffic enters a tunnel, and the SSH key it learned.
pub struct Opened {
    pub tunnel: Arc<Tunnel>,
    /// The SSH server's key, when this was the first connection.
    pub learned_key: Option<String>,
}

pub struct Tunnel {
    dir: PathBuf,
    socket: PathBuf,
    accept: JoinHandle<()>,
    /// Why the last connection through the tunnel failed on the SSH side.
    last_error: Arc<std::sync::Mutex<Option<String>>>,
}

impl Tunnel {
    /// The folder holding the socket (PostgreSQL's `socket` option).
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The socket itself (MySQL's `socket` option).
    pub fn socket(&self) -> &Path {
        &self.socket
    }

    /// Why the SSH side of the last connection failed, if it did: the
    /// database driver only sees the socket close.
    pub fn last_error(&self) -> Option<String> {
        self.last_error
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.accept.abort();
        let _ = fs::remove_file(&self.socket);
        let _ = fs::remove_dir(&self.dir);
    }
}

async fn connect(ssh: &SshTunnel) -> Result<(Session, Option<String>), String> {
    let seen = Arc::new(StdMutex::new(KeySeen::default()));
    let handler = Client {
        expected: ssh.host_key.clone(),
        seen: seen.clone(),
    };
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        nodelay: true,
        ..Default::default()
    });
    let address = (ssh.host.trim().to_string(), ssh.port_or_default());
    let result = tokio::time::timeout(SSH_TIMEOUT, client::connect(config, address, handler)).await;
    let fingerprint = seen
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .fingerprint
        .clone();
    let mut handle = match result {
        Err(_) => {
            return Err(format!(
                "The SSH server {}:{} gave no answer within 10 seconds",
                ssh.host,
                ssh.port_or_default()
            ))
        }
        Ok(Err(err)) => {
            if let Some(seen) = fingerprint.as_deref() {
                if !ssh.host_key.is_empty() && seen != ssh.host_key {
                    return Err(format!(
                        "The SSH server's key changed: it was {}, now it is {seen}. If the \
                         server was reinstalled, forget the saved key in this connection's \
                         SSH settings.",
                        ssh.host_key
                    ));
                }
            }
            return Err(format!("SSH connection failed: {err}"));
        }
        Ok(Ok(handle)) => handle,
    };

    let user = ssh.username.trim().to_string();
    let auth = if ssh.auth == "key" {
        let passphrase = Some(ssh.passphrase.as_str()).filter(|p| !p.is_empty());
        let key = decode_secret_key(&ssh.private_key, passphrase).map_err(|e| {
            let text = e.to_string().to_lowercase();
            if passphrase.is_none() && text.contains("encrypt") {
                "The SSH key has a passphrase: enter it in the SSH settings".to_string()
            } else if passphrase.is_some() && (text.contains("crypt") || text.contains("decrypt")) {
                "This passphrase belongs to another key: enter the SSH key's own passphrase"
                    .to_string()
            } else {
                format!("The SSH private key cannot be read: {e}")
            }
        })?;
        let hash = handle
            .best_supported_rsa_hash()
            .await
            .map_err(|e| format!("SSH: {e}"))?
            .flatten();
        let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
        handle.authenticate_publickey(user, key).await
    } else {
        handle
            .authenticate_password(user, ssh.password.clone())
            .await
    };
    match auth.map_err(|e| format!("SSH sign-in failed: {e}"))? {
        AuthResult::Success => {}
        AuthResult::Failure { .. } => {
            return Err(if ssh.auth == "key" {
                "The SSH server refused this user name and key".into()
            } else {
                "The SSH server refused this user name and password".into()
            })
        }
    }
    let learned = if ssh.host_key.is_empty() {
        fingerprint
    } else {
        None
    };
    Ok((Session { handle }, learned))
}

/// Open a tunnel to `target_host:target_port` through `ssh`, with its
/// socket at `dir/socket_name`. The SSH session is opened now (so a wrong
/// password shows at once) and again whenever it dropped.
pub async fn open(
    ssh: &SshTunnel,
    dir: PathBuf,
    socket_name: &str,
    target_host: String,
    target_port: u16,
) -> Result<Opened, String> {
    let (session, learned_key) = connect(ssh).await?;
    // The key is known from now on, also for reconnections.
    let mut ssh = ssh.clone();
    if let Some(key) = &learned_key {
        ssh.host_key = key.clone();
    }

    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("cannot create the tunnel's folder: {e}"))?;
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    let socket = dir.join(socket_name);
    let listener =
        UnixListener::bind(&socket).map_err(|e| format!("cannot open the tunnel: {e}"))?;
    let _ = fs::set_permissions(&socket, fs::Permissions::from_mode(0o600));

    let session = Arc::new(Mutex::new(Some(session)));
    let last_error = Arc::new(std::sync::Mutex::new(None::<String>));
    let errors = last_error.clone();
    let accept = tokio::spawn(async move {
        loop {
            let Ok((mut local, _)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            };
            let session = session.clone();
            let ssh = ssh.clone();
            let host = target_host.clone();
            let errors = errors.clone();
            let note = move |text: Option<String>| {
                *errors.lock().unwrap_or_else(|p| p.into_inner()) = text;
            };
            tokio::spawn(async move {
                let channel = {
                    let mut guard = session.lock().await;
                    if guard.as_ref().is_none_or(|s| s.handle.is_closed()) {
                        match connect(&ssh).await {
                            Ok((fresh, _)) => *guard = Some(fresh),
                            Err(err) => {
                                eprintln!("rast-db: SSH tunnel: {err}");
                                note(Some(err));
                                *guard = None;
                                return;
                            }
                        }
                    }
                    let Some(active) = guard.as_ref() else {
                        return;
                    };
                    active
                        .handle
                        .channel_open_direct_tcpip(
                            host.clone(),
                            u32::from(target_port),
                            "127.0.0.1",
                            0,
                        )
                        .await
                };
                match channel {
                    Ok(channel) => {
                        note(None);
                        let mut remote = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut local, &mut remote).await;
                    }
                    Err(err) => {
                        eprintln!("rast-db: SSH tunnel: {err}");
                        note(Some(format!(
                            "The SSH server reaches no database at {host}:{target_port} ({err}): \
                             give the database's host and port as the SSH server sees them"
                        )));
                    }
                }
            });
        }
    });
    Ok(Opened {
        tunnel: Arc::new(Tunnel {
            dir,
            socket,
            accept,
            last_error,
        }),
        learned_key,
    })
}
