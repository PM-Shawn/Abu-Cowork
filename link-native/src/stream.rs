use std::sync::Arc;

use iroh::endpoint::{Connection, RecvStream, SendStream};
use napi::{Env, Result, bindgen_prelude::{PromiseRaw, Uint8Array}};
use napi_derive::napi;
use tokio::sync::Mutex;

use crate::error;

#[napi]
pub struct LinkConnection(Connection);

impl From<Connection> for LinkConnection {
    fn from(connection: Connection) -> Self {
        Self(connection)
    }
}

#[napi]
impl LinkConnection {
    #[napi(getter)]
    pub fn remote_endpoint_id(&self) -> String {
        self.0.remote_id().to_z32()
    }

    #[napi(getter)]
    pub fn alpn(&self) -> Result<String> {
        String::from_utf8(self.0.alpn().to_vec()).map_err(error)
    }

    #[napi]
    pub async fn open_bi(&self) -> Result<LinkStream> {
        self.0.open_bi().await.map(LinkStream::from).map_err(error)
    }

    #[napi]
    pub async fn accept_bi(&self) -> Result<LinkStream> {
        self.0.accept_bi().await.map(LinkStream::from).map_err(error)
    }

    #[napi]
    pub fn close(&self, code: u32, reason: String) {
        self.0.close(code.into(), reason.as_bytes());
    }
}

#[napi]
pub struct LinkStream {
    send: Arc<Mutex<SendStream>>,
    recv: Mutex<RecvStream>,
}

impl From<(SendStream, RecvStream)> for LinkStream {
    fn from((send, recv): (SendStream, RecvStream)) -> Self {
        Self { send: Arc::new(Mutex::new(send)), recv: Mutex::new(recv) }
    }
}

#[napi]
impl LinkStream {
    #[napi]
    pub fn write<'a>(&self, env: &'a Env, chunk: Uint8Array) -> Result<PromiseRaw<'a, ()>> {
        let bytes = chunk.to_vec();
        let send = self.send.clone();
        env.spawn_future(async move { send.lock().await.write_all(&bytes).await.map_err(error) })
    }

    #[napi]
    pub async fn finish(&self) -> Result<()> {
        self.send.lock().await.finish().map_err(error)
    }

    #[napi]
    pub async fn read(&self, max: u32) -> Result<Option<Uint8Array>> {
        if max == 0 {
            return Err(error("Expected a positive read length"));
        }
        let chunk = self.recv.lock().await.read_chunk(max as usize).await.map_err(error)?;
        Ok(chunk.map(|bytes| bytes.to_vec().into()))
    }
}
