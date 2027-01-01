use std::sync::{Arc, Mutex as SyncMutex, RwLock, Weak};

use iroh::endpoint::{Connection, ConnectionError, ReadError, RecvStream, SendStream};
use napi::{Env, Result, bindgen_prelude::{PromiseRaw, Uint8Array}};
use napi_derive::napi;
use tokio::sync::Mutex;

use crate::error;

/// One stream's halves. Taken when the endpoint closes: a stream keeps its connection, and with
/// it the endpoint's UDP sockets, alive for as long as the JavaScript object is not collected.
pub(crate) struct StreamSlot {
    send: Mutex<Option<SendStream>>,
    recv: Mutex<Option<RecvStream>>,
}

/// One connection and the streams opened on it, released together when the endpoint closes.
pub(crate) struct ConnectionSlot {
    connection: RwLock<Option<Connection>>,
    streams: SyncMutex<Vec<Weak<StreamSlot>>>,
}

impl ConnectionSlot {
    /// Drops the connection and every stream on it. Runs after the endpoint has closed, when no
    /// read or write can still be waiting on the network.
    pub(crate) async fn release(&self) {
        self.connection.write().expect("connection lock poisoned").take();
        let streams: Vec<Arc<StreamSlot>> = self.streams.lock().expect("stream list poisoned")
            .drain(..).filter_map(|stream| stream.upgrade()).collect();
        for stream in streams {
            stream.send.lock().await.take();
            stream.recv.lock().await.take();
        }
    }
}

#[napi]
pub struct LinkConnection {
    slot: Arc<ConnectionSlot>,
    remote_endpoint_id: String,
    alpn: Vec<u8>,
}

impl LinkConnection {
    /// Wraps a connection and records it with its endpoint, which releases it on close.
    pub(crate) fn tracked(connection: Connection, registry: &SyncMutex<Vec<Weak<ConnectionSlot>>>) -> Self {
        let remote_endpoint_id = connection.remote_id().to_z32();
        let alpn = connection.alpn().to_vec();
        let slot = Arc::new(ConnectionSlot { connection: RwLock::new(Some(connection)), streams: SyncMutex::new(Vec::new()) });
        let mut registry = registry.lock().expect("connection list poisoned");
        registry.retain(|entry| entry.strong_count() > 0);
        registry.push(Arc::downgrade(&slot));
        Self { slot, remote_endpoint_id, alpn }
    }

    fn current(&self) -> Result<Connection> {
        self.slot.connection.read().expect("connection lock poisoned").clone()
            .ok_or_else(|| error("EndpointClosed"))
    }

    fn track(&self, (send, recv): (SendStream, RecvStream)) -> LinkStream {
        let stream = Arc::new(StreamSlot { send: Mutex::new(Some(send)), recv: Mutex::new(Some(recv)) });
        let mut streams = self.slot.streams.lock().expect("stream list poisoned");
        streams.retain(|entry| entry.strong_count() > 0);
        streams.push(Arc::downgrade(&stream));
        LinkStream(stream)
    }
}

#[napi]
impl LinkConnection {
    #[napi(getter)]
    pub fn remote_endpoint_id(&self) -> String {
        self.remote_endpoint_id.clone()
    }

    #[napi(getter)]
    pub fn alpn(&self) -> Result<String> {
        String::from_utf8(self.alpn.clone()).map_err(error)
    }

    #[napi]
    pub async fn open_bi(&self) -> Result<LinkStream> {
        let halves = self.current()?.open_bi().await.map_err(error)?;
        Ok(self.track(halves))
    }

    #[napi]
    pub async fn accept_bi(&self) -> Result<LinkStream> {
        let halves = self.current()?.accept_bi().await.map_err(error)?;
        Ok(self.track(halves))
    }

    #[napi]
    pub fn close(&self, code: u32, reason: String) {
        // A connection its endpoint released is closed already.
        if let Ok(connection) = self.current() {
            connection.close(code.into(), reason.as_bytes());
        }
    }

    /// Waits for the connection to end; the peer's code and reason when the peer closed it,
    /// null for any other end (timeout, reset, closed here).
    #[napi]
    pub async fn closed(&self) -> Result<Option<PeerClose>> {
        let Ok(connection) = self.current() else { return Ok(None) };
        match connection.closed().await {
            ConnectionError::ApplicationClosed(close) => Ok(Some(PeerClose {
                code: u32::try_from(close.error_code.into_inner()).map_err(error)?,
                reason: String::from_utf8_lossy(&close.reason).into_owned(),
            })),
            _ => Ok(None),
        }
    }
}

#[napi(object)]
pub struct PeerClose {
    pub code: u32,
    pub reason: String,
}

#[napi]
pub struct LinkStream(Arc<StreamSlot>);

#[napi]
impl LinkStream {
    #[napi]
    pub fn write<'a>(&self, env: &'a Env, chunk: Uint8Array) -> Result<PromiseRaw<'a, ()>> {
        let bytes = chunk.to_vec();
        let stream = self.0.clone();
        env.spawn_future(async move {
            let mut send = stream.send.lock().await;
            send.as_mut().ok_or_else(|| error("EndpointClosed"))?.write_all(&bytes).await.map_err(error)
        })
    }

    #[napi]
    pub async fn finish(&self) -> Result<()> {
        let mut send = self.0.send.lock().await;
        send.as_mut().ok_or_else(|| error("EndpointClosed"))?.finish().map_err(error)
    }

    #[napi]
    pub async fn read(&self, max: u32) -> Result<Option<Uint8Array>> {
        if max == 0 {
            return Err(error("Expected a positive read length"));
        }
        let mut recv = self.0.recv.lock().await;
        let chunk = recv.as_mut().ok_or_else(|| error("EndpointClosed"))?
            .read_chunk(max as usize).await.map_err(|reason| match reason {
                ReadError::ConnectionLost(_) => error("ConnectionLost"),
                other => error(other),
            })?;
        Ok(chunk.map(|bytes| bytes.to_vec().into()))
    }
}
