mod forward;
mod admission;
mod http;
mod pair;
mod registry;

use std::{
    env, fs, future::Future,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail, ensure};
use admission::Admission;
use iroh::{Endpoint, RelayMode, RelayUrl, SecretKey, endpoint::presets};
use tokio::{
    io::{AsyncRead, AsyncWrite, copy_bidirectional},
    net::{TcpListener, TcpStream},
    sync::{Semaphore, SemaphorePermit},
    task::JoinSet,
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor, rustls::{self, pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject}},
};

use crate::{http::DnsUpdate, pair::{Group, PairService}, registry::Registry};

const HELLO_TIMEOUT: Duration = Duration::from_secs(10);

fn setting(name: &str) -> Result<String> {
    env::var(name).with_context(|| format!("required setting {name}"))
}

fn capacity(name: &str, default: usize) -> Result<usize> {
    match env::var(name) {
        Ok(value) => Ok(value.parse::<std::num::NonZeroUsize>()?.get()),
        Err(env::VarError::NotPresent) => Ok(default),
        Err(error) => Err(error.into()),
    }
}

fn acl_address(address: &str) -> Result<SocketAddr> {
    let addr: SocketAddr = address.parse()?;
    ensure!(addr.ip().is_loopback(), "ACL must bind to loopback");
    Ok(addr)
}

fn source_ip(ip: IpAddr) -> IpAddr {
    ip.to_canonical()
}

fn tls(cert: &Path, key: &Path) -> Result<TlsAcceptor> {
    let certs = CertificateDer::pem_file_iter(cert)?.collect::<std::result::Result<Vec<_>, _>>()?;
    let config = rustls::ServerConfig::builder().with_no_client_auth()
        .with_single_cert(certs, PrivateKeyDer::from_pem_file(key)?)?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

struct Gate {
    zone: String,
    tls: TlsAcceptor,
    pair: PairService,
    endpoint: Endpoint,
    relay: RelayUrl,
    registry: Arc<Registry>,
    dns: Arc<DnsUpdate>,
    limits: PublicLimits,
}

struct PublicLimits {
    hello: Semaphore,
    relay: Semaphore,
    pair_tls: Semaphore,
    management: Semaphore,
    visitors: Semaphore,
}

impl PublicLimits {
    fn new(per_service: usize) -> Self {
        Self {
            hello: Semaphore::new(per_service),
            relay: Semaphore::new(per_service),
            pair_tls: Semaphore::new(per_service),
            management: Semaphore::new(per_service),
            visitors: Semaphore::new(per_service),
        }
    }

    fn reserve(&self, label: &str) -> Result<SemaphorePermit<'_>> {
        let capacity = match label {
            "pair" => &self.pair_tls,
            "gate" => &self.management,
            "relay" => &self.relay,
            _ => &self.visitors,
        };
        Ok(capacity.try_acquire()?)
    }

    async fn classify<S: AsyncRead + AsyncWrite + Unpin>(
        &self, socket: S, zone: &str,
    ) -> Result<(String, impl AsyncRead + AsyncWrite + Unpin + use<S>, SemaphorePermit<'_>)> {
        let _hello = self.hello.try_acquire()?;
        let (name, visitor) = forward::sniff(socket).await?;
        let label = name.strip_suffix(&format!(".{zone}")).context("unknown SNI zone")?;
        let permit = self.reserve(label)?;
        Ok((label.to_owned(), visitor, permit))
    }
}

impl Gate {
    async fn public(&self, socket: impl AsyncRead + AsyncWrite + Unpin + Send + 'static, peer: SocketAddr) -> Result<()> {
        let (label, mut visitor, permit) = self.limits.classify(socket, &self.zone).await?;
        match label.as_str() {
            "relay" => {
                let mut upstream = TcpStream::connect("127.0.0.1:9334").await?;
                copy_bidirectional(&mut visitor, &mut upstream).await?;
            }
            "pair" | "gate" => {
                let stream = timeout(HELLO_TIMEOUT, self.tls.accept(visitor)).await??;
                if label == "pair" {
                    drop(permit);
                    self.pair.serve(stream, source_ip(peer.ip())).await?;
                } else {
                    http::serve(stream, self.registry.clone(), Some(self.dns.clone())).await?;
                }
            }
            _ => {
                let name = format!("{label}.{}", self.zone);
                let registry = self.registry.clone();
                let route = tokio::task::spawn_blocking(move || registry.watch_route(&name))
                    .await??
                    .context("unknown server name")?;
                forward::forward(visitor, peer, &self.endpoint, route, Some(&self.relay)).await?;
            }
        }
        Ok(())
    }
}

async fn listen<F, Fut>(listener: TcpListener, handler: F) -> Result<()>
where
    F: Fn(TcpStream, SocketAddr) -> Result<Fut>,
    Fut: Future<Output = Result<()>> + Send + 'static,
{
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            Some(client) = clients.join_next() => {
                if let Err(error) = client? {
                    log_connection_error(std::io::stderr().lock(), &error)?;
                }
            }
            accepted = listener.accept() => match accepted {
                Ok((socket, peer)) => match handler(socket, peer) {
                    Ok(client) => { clients.spawn(client); }
                    Err(error) => eprintln!("Connection refused: {error}"),
                },
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionAborted => {
                    eprintln!("Incoming connection aborted: {error}");
                }
                Err(error) => return Err(error.into()),
            }
        }
    }
}

fn log_connection_error(mut output: impl std::io::Write, error: &anyhow::Error) -> std::io::Result<()> {
    writeln!(output, "Connection ended: {error}")
}

#[tokio::main]
async fn main() -> Result<()> {
    let dir = PathBuf::from(setting("ABU_STATE_DIR")?);
    let zone = setting("ABU_ZONE")?.to_ascii_lowercase();
    let group = setting("ABU_GROUP")?;
    let pairing = match group.as_str() {
        "self" => Group::SelfHosted,
        "cn" => Group::Cn,
        "global" => Group::Global,
        _ => bail!("ABU_GROUP must be self, cn or global"),
    };
    let key: [u8; 32] = fs::read(setting("ABU_IDENTITY_FILE")?)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("expected a 32-byte gate identity"))?;
    let key = SecretKey::from_bytes(&key);
    let device_limit = capacity("ABU_DEVICE_LIMIT", registry::DEFAULT_DEVICE_LIMIT)?;
    let registry = Arc::new(Registry::open_with_device_limit(&dir, &zone, key.public(), Arc::new(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock predates epoch")
            .as_secs() as i64
    }), device_limit)?);
    let pair = PairService::open(pairing, &dir, registry.clone(), capacity("ABU_PAIR_SOURCE_LIMIT", 65536)?)?;
    let relay: RelayUrl = format!("https://relay.{zone}/").parse()?;
    let dns = Arc::new(DnsUpdate {
        server: setting("ABU_DNS_UPDATE_SERVER")?.parse()?,
        zone: zone.clone(),
        key_file: setting("ABU_TSIG_FILE")?.into(),
    });
    ensure!(dns.key_file.is_file(), "missing DNS update key");
    let tls = tls(Path::new(&setting("ABU_TLS_CHAIN")?), Path::new(&setting("ABU_TLS_KEY")?))?;
    let acl = TcpListener::bind(acl_address("127.0.0.1:9150")?).await?;
    let public = TcpListener::bind(setting("ABU_TLS_LISTEN")?).await?;
    let raw = if group == "self" {
        Some(TcpListener::bind(setting("ABU_PAIR_LISTEN")?).await?)
    } else {
        None
    };
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .relay_mode(RelayMode::custom([relay.clone()]))
        .bind().await?;
    let gate = Arc::new(Gate {
        zone, tls, pair, endpoint, relay, registry: registry.clone(), dns,
        limits: PublicLimits::new(1024),
    });
    let admission = Admission::new(4096, 64);
    let serve_public = listen(public, |socket, peer| {
        let gate = gate.clone();
        let socket = admission.accept(socket, peer.ip())?;
        Ok(async move { gate.public(socket, peer).await })
    });
    let acl_limit = Arc::new(Semaphore::new(256));
    let serve_acl = listen(acl, |socket, _| {
        let registry = registry.clone();
        let limit = acl_limit.clone();
        Ok(async move {
            let _permit = limit.try_acquire()?;
            http::serve(socket, registry, None).await
        })
    });
    let serve_pair = async {
        if let Some(listener) = raw {
            listen(listener, |socket, peer| {
                let gate = gate.clone();
                let socket = admission.accept(socket, peer.ip())?;
                Ok(async move { gate.pair.serve(socket, source_ip(peer.ip())).await })
            }).await
        } else {
            std::future::pending().await
        }
    };
    tokio::try_join!(serve_public, serve_acl, serve_pair)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    #[test]
    fn private_acl_listener_requires_loopback() {
        assert!(acl_address("127.0.0.1:9150").is_ok());
        assert!(acl_address("[::1]:9150").is_ok());
        assert!(acl_address("0.0.0.0:9150").is_err());
    }

    #[test]
    fn ipv4_mapped_clients_share_the_ipv4_rate_limit() {
        let ip = Ipv4Addr::new(192, 0, 2, 7);
        assert_eq!(source_ip(ip.to_ipv6_mapped().into()), IpAddr::V4(ip));
    }

    #[test]
    fn occupied_relay_capacity_preserves_other_public_services() {
        let limits = PublicLimits::new(1);
        let _relay = limits.reserve("relay").unwrap();
        assert!(limits.reserve("relay").is_err());
        let _pairing = limits.reserve("pair").unwrap();
        let _admin = limits.reserve("gate").unwrap();
        let _visitor = limits.reserve("user").unwrap();
        assert!(limits.hello.try_acquire().is_ok());
    }
}
