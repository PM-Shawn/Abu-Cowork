use std::{
    collections::HashMap, io, net::IpAddr, pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
};
use anyhow::{Result, ensure};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

pub struct Admission {
    total: usize,
    per_source: usize,
    active: Arc<Mutex<Active>>,
}

#[derive(Default)]
struct Active {
    total: usize,
    sources: HashMap<IpAddr, usize>,
}

impl Admission {
    pub fn new(total: usize, per_source: usize) -> Self {
        Self { total, per_source, active: Arc::default() }
    }

    pub fn accept<S>(&self, stream: S, ip: IpAddr) -> Result<Admitted<S>> {
        let ip = crate::source_ip(ip);
        let mut active = self.active.lock().unwrap();
        ensure!(active.total < self.total, "connectionCapacityReached");
        let count = active.sources.entry(ip).or_default();
        ensure!(*count < self.per_source, "sourceConnectionCapacityReached");
        *count += 1;
        active.total += 1;
        Ok(Admitted { stream, ip, active: self.active.clone() })
    }
}

pub struct Admitted<S> {
    stream: S,
    ip: IpAddr,
    active: Arc<Mutex<Active>>,
}

impl<S> Drop for Admitted<S> {
    fn drop(&mut self) {
        let mut active = self.active.lock().unwrap();
        let count = active.sources.get_mut(&self.ip).expect("admitted stream");
        *count -= 1;
        if *count == 0 {
            active.sources.remove(&self.ip);
        }
        active.total -= 1;
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Admitted<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Admitted<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn source_and_global_slots_follow_stream_lifetime() {
        let admission = Admission::new(2, 1);
        let ip = Ipv4Addr::new(192, 0, 2, 1);
        let first = admission.accept((), ip.into()).unwrap();
        assert!(admission.accept((), ip.to_ipv6_mapped().into()).is_err());
        let other = admission.accept((), [192, 0, 2, 2].into()).unwrap();
        assert!(admission.accept((), [192, 0, 2, 3].into()).is_err());
        drop(first);
        assert!(admission.accept((), ip.into()).is_ok());
        drop(other);
    }
}
