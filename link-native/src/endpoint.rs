use std::{
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Weak},
};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey,
    endpoint::{BindOpts, Connection, presets},
};
use napi::{
    Env, Result,
    bindgen_prelude::{PromiseRaw, Uint8Array},
};
use napi_derive::napi;
use tokio::{sync::{Mutex, mpsc}, task::{JoinHandle, JoinSet}};

use crate::{error, stream::{ConnectionSlot, LinkConnection}};

#[napi(object)]
pub struct BindOptions {
    pub secret_key: Uint8Array,
    pub relay_urls: Vec<String>,
    pub alpns: Vec<String>,
    pub bind_port: Option<u16>,
    pub disable_relay: Option<bool>,
}

#[napi(object)]
#[derive(Default)]
pub struct ConnectOptions {
    pub direct_addrs: Option<Vec<String>>,
    pub relay_url: Option<String>,
}

#[napi]
pub fn generate_secret_key() -> Uint8Array {
    SecretKey::generate().to_bytes().to_vec().into()
}

#[napi]
pub struct LinkEndpoint {
    /// Dropped by `close`: iroh releases the UDP sockets only when the last handle goes, and
    /// the JavaScript object can outlive `close` until it is garbage collected.
    endpoint: std::sync::RwLock<Option<Endpoint>>,
    id: String,
    relay_urls: Vec<RelayUrl>,
    connections: Mutex<Option<mpsc::Receiver<Connection>>>,
    /// The task that accepts connections holds a handle as well; `close` waits for it to end.
    accepting: Mutex<Option<JoinHandle<()>>>,
    /// Every connection handed to JavaScript; each holds the sockets too, so `close` releases them.
    handed_out: std::sync::Mutex<Vec<Weak<ConnectionSlot>>>,
}

const ACCEPT_CAPACITY: usize = 64;

async fn accept_connections(endpoint: Endpoint, connections: mpsc::Sender<Connection>) {
    let mut handshakes = JoinSet::new();
    loop {
        tokio::select! {
            _ = endpoint.closed() => break,
            _ = connections.closed() => break,
            Some(result) = handshakes.join_next() => result.expect("handshake task panicked"),
            incoming = endpoint.accept(), if handshakes.len() < ACCEPT_CAPACITY => {
                let Some(incoming) = incoming else { break };
                let connections = connections.clone();
                handshakes.spawn(async move {
                    if let Ok(connection) = incoming.await {
                        let _ = connections.send(connection).await;
                    }
                });
            }
        }
    }
    // A handshake under way holds the endpoint until its task is gone.
    handshakes.shutdown().await;
}

#[napi]
impl LinkEndpoint {
    #[napi]
    pub fn bind(env: &Env, opts: BindOptions) -> Result<PromiseRaw<'_, LinkEndpoint>> {
        let key = opts.secret_key.as_ref().try_into()
            .map(SecretKey::from_bytes)
            .map_err(|_| error("Expected a 32-byte Ed25519 secret key"));
        env.spawn_future(async move {
            Self::open(key?, opts.relay_urls, opts.alpns, opts.bind_port, opts.disable_relay.unwrap_or(false)).await
        })
    }

    async fn open(key: SecretKey, relay_urls: Vec<String>, alpns: Vec<String>, bind_port: Option<u16>, disable_relay: bool) -> Result<Self> {
        let mut builder = Endpoint::builder(presets::Minimal)
            .secret_key(key)
            .alpns(alpns.into_iter().map(String::into_bytes).collect());
        let mut relays = Vec::new();
        if !disable_relay && !relay_urls.is_empty() {
            relays = relay_urls.iter()
                .map(|url| url.parse())
                .collect::<std::result::Result<Vec<RelayUrl>, _>>()
                .map_err(error)?;
            builder = builder.relay_mode(RelayMode::custom(relays.iter().cloned()));
        }
        if let Some(port) = bind_port {
            builder = builder.clear_ip_transports()
                .bind_addr(SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)))
                .map_err(error)?
                .bind_addr_with_opts(
                    SocketAddr::from((Ipv6Addr::UNSPECIFIED, port)),
                    BindOpts::default().set_is_required(false),
                )
                .map_err(error)?;
        }
        let endpoint = builder.bind().await.map_err(error)?;
        let (sender, receiver) = mpsc::channel(ACCEPT_CAPACITY);
        let accepting = tokio::spawn(accept_connections(endpoint.clone(), sender));
        let id = endpoint.id().to_z32();
        Ok(Self {
            endpoint: std::sync::RwLock::new(Some(endpoint)),
            id,
            relay_urls: relays,
            connections: Mutex::new(Some(receiver)),
            accepting: Mutex::new(Some(accepting)),
            handed_out: std::sync::Mutex::new(Vec::new()),
        })
    }

    fn current(&self) -> Result<Endpoint> {
        self.endpoint.read().expect("endpoint lock poisoned").clone()
            .ok_or_else(|| error("EndpointClosed"))
    }

    #[napi(getter)]
    pub fn endpoint_id(&self) -> String {
        self.id.clone()
    }

    #[napi]
    pub async fn connect(
        &self,
        endpoint_id: String,
        alpn: String,
        opts: Option<ConnectOptions>,
    ) -> Result<LinkConnection> {
        let endpoint = self.current()?;
        let opts = opts.unwrap_or_default();
        let mut addr = EndpointAddr::new(EndpointId::from_z32(&endpoint_id).map_err(error)?);
        for direct in opts.direct_addrs.unwrap_or_default() {
            for ip in tokio::net::lookup_host(direct).await.map_err(error)? {
                addr = addr.with_ip_addr(ip);
            }
        }
        if let Some(url) = opts.relay_url {
            if self.relay_urls.is_empty() {
                return Err(error("Relay transport disabled"));
            }
            addr = addr.with_relay_url(url.parse().map_err(error)?);
        } else {
            for relay in &self.relay_urls {
                addr = addr.with_relay_url(relay.clone());
            }
        }
        let connection = endpoint.connect(addr, alpn.as_bytes()).await.map_err(error)?;
        Ok(LinkConnection::tracked(connection, &self.handed_out))
    }

    #[napi]
    pub async fn accept(&self) -> Result<LinkConnection> {
        let mut connections = self.connections.lock().await;
        let receiver = connections.as_mut().ok_or_else(|| error("EndpointClosed"))?;
        receiver.recv().await
            .filter(|_| self.endpoint.read().expect("endpoint lock poisoned").as_ref().is_some_and(|endpoint| !endpoint.is_closed()))
            .map(|connection| LinkConnection::tracked(connection, &self.handed_out))
            .ok_or_else(|| error("EndpointClosed"))
    }

    /// Closes the endpoint and returns once its UDP sockets are closed, so its port is free for the next bind.
    #[napi]
    pub async fn close(&self) {
        let endpoint = self.endpoint.write().expect("endpoint lock poisoned").take();
        if let Some(endpoint) = &endpoint {
            endpoint.close().await;
        }
        self.connections.lock().await.take();
        // The accept task stops once the endpoint closes, and drops its handle with it.
        let accepting = self.accepting.lock().await.take();
        if let Some(accepting) = accepting {
            accepting.await.expect("accept task panicked");
        }
        let handed_out: Vec<Arc<ConnectionSlot>> = self.handed_out.lock().expect("connection list poisoned")
            .drain(..).filter_map(|slot| slot.upgrade()).collect();
        for slot in handed_out {
            slot.release().await;
        }
        if let Some(endpoint) = endpoint {
            release_sockets(endpoint).await;
        }
    }
}

/// Drops the last handle of a closed endpoint and returns once its sockets are closed. Inside a tokio runtime
/// the socket's drop hands `close(2)` to the blocking pool and returns before the port is free; on a thread
/// outside any runtime it closes the socket before the drop returns.
async fn release_sockets(endpoint: Endpoint) {
    let (released, done) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        drop(endpoint);
        released.send(()).expect("close is waiting");
    });
    done.await.expect("socket release thread panicked");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::UdpSocket;

    /// A UDP port no socket on this machine holds.
    fn free_port() -> u16 {
        UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap().local_addr().unwrap().port()
    }

    // The server binds its port again after `close` when the connection service address changes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn close_frees_the_port_for_the_next_bind() {
        let port = free_port();
        for attempt in 0..200 {
            let endpoint = LinkEndpoint::open(SecretKey::generate(), Vec::new(), vec!["abu/test".into()], Some(port), true)
                .await.unwrap();
            endpoint.close().await;
            if let Err(error) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port)) {
                panic!("attempt {attempt}: the port is still bound after close: {error}");
            }
        }
    }
}
