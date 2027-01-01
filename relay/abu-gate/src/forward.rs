use std::{io::Cursor, net::SocketAddr, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use iroh::{Endpoint, EndpointAddr, RelayUrl};
use tokio::{
    io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
};
use tokio_rustls::rustls::server::Acceptor;

use crate::registry::Route;

const HTTP_ALPN: &[u8] = b"abu-http/1";
const MAX_CLIENT_HELLO_BYTES: usize = 64 * 1024;

pub async fn sniff<S>(mut stream: S) -> Result<(String, impl AsyncRead + AsyncWrite + Unpin)>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut prefix = Vec::new();
    let hostname = tokio::time::timeout(Duration::from_secs(10), async {
        let mut acceptor = Acceptor::default();
        let mut chunk = [0; 4096];
        loop {
            let remaining = MAX_CLIENT_HELLO_BYTES - prefix.len();
            ensure!(remaining > 0, "ClientHello exceeds the size limit");
            let capacity = remaining.min(chunk.len());
            let size = stream.read(&mut chunk[..capacity]).await?;
            ensure!(size > 0, "connection ended before ClientHello");
            prefix.extend_from_slice(&chunk[..size]);
            let mut unread = &chunk[..size];
            while !unread.is_empty() {
                ensure!(
                    acceptor.read_tls(&mut unread)? > 0,
                    "incomplete ClientHello"
                );
                if let Some(accepted) = acceptor.accept().map_err(|(error, _)| error)? {
                    let hello = accepted.client_hello();
                    let name = hello.server_name().context("ClientHello has no SNI")?;
                    return Ok::<_, anyhow::Error>(name.to_ascii_lowercase());
                }
            }
        }
    })
    .await
    .context("ClientHello timed out")??;

    let (read, write) = io::split(stream);
    Ok((hostname, io::join(Cursor::new(prefix).chain(read), write)))
}

pub async fn forward<S>(
    mut visitor: S,
    peer: SocketAddr,
    endpoint: &Endpoint,
    route: watch::Receiver<Route>,
    relay: Option<&RelayUrl>,
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let current = *route.borrow();
    let mut target = EndpointAddr::new(current.endpoint_id);
    if let Some(url) = relay {
        target = target.with_relay_url(url.clone());
    }

    while_current(route, async {
        let connection = endpoint.connect(target, HTTP_ALPN).await?;
        let (mut send, recv) = connection.open_bi().await?;
        let mut tunnel = io::join(recv, &mut send);
        transfer(&mut visitor, peer, &mut tunnel).await?;
        ensure!(send.stopped().await?.is_none(), "server stopped the visitor stream");
        Ok(())
    }).await
}

pub(crate) async fn while_current(
    mut route: watch::Receiver<Route>, transfer: impl Future<Output = Result<()>>,
) -> Result<()> {
    tokio::select! {
        biased;
        _ = route.changed() => bail!("registered route changed"),
        result = transfer => result,
    }
}

async fn transfer<S, T>(visitor: &mut S, peer: SocketAddr, tunnel: &mut T) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
    T: AsyncRead + AsyncWrite + Unpin,
{
    let mut header = serde_json::to_vec(&serde_json::json!({ "remoteAddr": peer }))?;
    header.push(b'\n');
    tunnel.write_all(&header).await?;
    io::copy_bidirectional(visitor, tunnel).await?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::registry::{ActionKind, Registry, domain_for, test_support::signed};
    use iroh::{EndpointId, SecretKey, address_lookup::memory::MemoryLookup, endpoint::presets};
    use std::{path::Path, sync::Arc};
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader, duplex},
        net::{TcpListener, TcpStream},
    };
    use tokio_rustls::{
        TlsAcceptor, TlsConnector,
        rustls::{
            ClientConfig, ClientConnection, RootCertStore, ServerConfig,
            pki_types::{CertificateDer, PrivateKeyDer, UnixTime, pem::PemObject},
            time_provider::TimeProvider,
        },
    };

    // Test-only certificate for *.forward.test.
    const CERT: &[u8] = b"-----BEGIN CERTIFICATE-----
MIIBnzCCAUWgAwIBAgIUdGhtizX3dZ30u9nA+OXGUR1i/MgwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMZm9yd2FyZC50ZXN0MB4XDTI2MTIxMDAwMzMyOVoXDTM2MTIw
NzAwMzMyOVowFzEVMBMGA1UEAwwMZm9yd2FyZC50ZXN0MFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAErtAZpKOUhCJghIiKicuCj26RCM1ULWleAEBRBhoZbFR+iggW
6MrcPN5Ht/TwRzQQldk9XRkU301R+4tJrCNg2aNvMG0wHQYDVR0OBBYEFPD6nDwr
9rrZKEBWvIhSzOLjwiXoMBkGA1UdEQQSMBCCDiouZm9yd2FyZC50ZXN0MAwGA1Ud
EwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMAoG
CCqGSM49BAMCA0gAMEUCIQDCmYupq6WllGMnSqxu/5S+Sqg2Nu6ZSIeCqnWnwEZq
XQIgTAgyVk3Hr6j+3FgSGUu5dtL3TcIpyvnn0EDci6eKV3Q=
-----END CERTIFICATE-----";
    const KEY: &[u8] = b"-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgM+t4htu/NS7HMScD
XcggZddXHdziW4tl/wg3rRgouZuhRANCAASu0Bmko5SEImCEiIqJy4KPbpEIzVQt
aV4AQFEGGhlsVH6KCBboytw83ke39PBHNBCV2T1dGRTfTVH7i0msI2DZ
-----END PRIVATE KEY-----";

    #[derive(Debug)]
    struct TestTime;

    impl TimeProvider for TestTime {
        fn current_time(&self) -> Option<UnixTime> {
            Some(UnixTime::since_unix_epoch(Duration::from_secs(
                1_900_000_000,
            )))
        }
    }

    pub(crate) fn tls() -> (TlsAcceptor, TlsConnector) {
        let cert = CertificateDer::from_pem_slice(CERT).unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(cert.clone()).unwrap();
        let mut client = ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        client.time_provider = Arc::new(TestTime);
        let server = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert], PrivateKeyDer::from_pem_slice(KEY).unwrap())
            .unwrap();
        (
            TlsAcceptor::from(Arc::new(server)),
            TlsConnector::from(Arc::new(client)),
        )
    }

    fn hello(name: &str) -> Vec<u8> {
        let mut config = ClientConfig::builder()
            .with_root_certificates(RootCertStore::empty())
            .with_no_client_auth();
        config.max_fragment_size = Some(64);
        let mut client =
            ClientConnection::new(Arc::new(config), name.to_owned().try_into().unwrap()).unwrap();
        let mut bytes = Vec::new();
        client.write_tls(&mut bytes).unwrap();
        bytes
    }

    #[tokio::test]
    async fn fragmented_hello_and_read_ahead_reach_the_backend_unchanged() {
        let mut input = hello("Pair.Forward.Test");
        input.extend_from_slice(b"after hello");
        let (mut sender, receiver) = duplex(13);
        let send = async {
            sender.write_all(&input).await.unwrap();
            sender.shutdown().await.unwrap();
            let mut reply = [0; 2];
            sender.read_exact(&mut reply).await.unwrap();
            assert_eq!(&reply, b"ok");
        };
        let inspect = async {
            let (name, mut stream) = sniff(receiver).await.unwrap();
            assert_eq!(name, "pair.forward.test");
            let mut bytes = Vec::new();
            stream.read_to_end(&mut bytes).await.unwrap();
            assert_eq!(bytes, input);
            stream.write_all(b"ok").await.unwrap();
        };
        tokio::join!(send, inspect);
    }

    #[tokio::test]
    async fn absent_sni_and_truncated_client_hello_are_refused() {
        let mut truncated = hello("pair.forward.test");
        truncated.pop();
        for bytes in [hello("127.0.0.1"), truncated, b"not TLS".to_vec()] {
            let stream = tokio::io::join(Cursor::new(bytes), tokio::io::sink());
            assert!(sniff(stream).await.is_err());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn requester_must_finish_the_hello_within_ten_seconds() {
        let (mut slow, stream) = duplex(32);
        slow.write_all(&hello("web.forward.test")[..5])
            .await
            .unwrap();
        assert_eq!(
            sniff(stream).await.err().unwrap().to_string(),
            "ClientHello timed out"
        );
    }

    #[tokio::test]
    async fn backend_reads_the_peer_address_and_completes_the_replayed_tls_handshake() {
        let (acceptor, connector) = tls();
        let peer = "[2001:db8::3]:49152".parse().unwrap();
        let (client, visitor) = duplex(4096);
        let (mut tunnel, backend) = duplex(4096);
        let client = async {
            let mut stream = connector
                .connect("web.forward.test".try_into().unwrap(), client)
                .await
                .unwrap();
            stream.write_all(b"hello").await.unwrap();
            stream.flush().await.unwrap();
            let mut reply = [0; 2];
            stream.read_exact(&mut reply).await.unwrap();
            assert_eq!(&reply, b"ok");
        };
        let gate = async {
            let (host, mut stream) = sniff(visitor).await.unwrap();
            assert_eq!(host, "web.forward.test");
            transfer(&mut stream, peer, &mut tunnel).await.unwrap();
        };
        let server = async {
            let mut tunnel = BufReader::new(backend);
            let mut line = String::new();
            tunnel.read_line(&mut line).await.unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&line).unwrap(),
                serde_json::json!({"remoteAddr": "[2001:db8::3]:49152"})
            );
            let mut stream = acceptor.accept(tunnel).await.unwrap();
            let mut message = [0; 5];
            stream.read_exact(&mut message).await.unwrap();
            assert_eq!(&message, b"hello");
            stream.write_all(b"ok").await.unwrap();
            stream.flush().await.unwrap();
        };
        tokio::join!(client, gate, server);
    }

    async fn local_endpoint(key: u8, lookup: &MemoryLookup) -> Result<Endpoint> {
        Ok(Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::from_bytes(&[key; 32]))
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>()?)?
            .alpns(vec![HTTP_ALPN.to_vec()])
            .address_lookup(lookup.clone())
            .bind()
            .await?)
    }

    #[tokio::test]
    #[ignore = "needs network sockets"]
    async fn local_tls_forwards_the_peer_address_and_moves_live_traffic_to_the_new_generation()
    -> Result<()> {
        const ZONE: &str = "forward.test";
        let lookup = MemoryLookup::new();
        let gate = local_endpoint(1, &lookup).await?;
        let old = local_endpoint(2, &lookup).await?;
        let new = local_endpoint(3, &lookup).await?;
        for backend in [&old, &new] {
            lookup.add_endpoint_info(
                EndpointAddr::new(backend.id()).with_ip_addr(backend.bound_sockets()[0]),
            );
        }

        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
        std::fs::create_dir_all(&scratch)?;
        let directory = tempfile::tempdir_in(scratch)?;
        let registry = Arc::new(Registry::open(directory.path(), ZONE, gate.id(), Arc::new(|| 100))?);
        let address_key = SecretKey::from_bytes(&[4; 32]);
        let host = domain_for(&address_key.public(), ZONE);
        let register = async |id: EndpointId, generation: u8| -> Result<()> {
            let action = serde_json::json!({
                "type": "registerDomain", "host": host, "endpointId": id.to_z32(), "generation": generation
            });
            let response = crate::http::execute(
                registry.clone(),
                signed(&address_key, ZONE, 100, generation, action),
                ActionKind::RegisterDomain,
                async |_, _, _| unreachable!(),
            ).await;
            ensure!(response.status().is_success(), "domain registration failed");
            Ok(())
        };
        register(old.id(), 1).await?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let (acceptor, connector) = tls();
        let gateway = async || -> Result<()> {
            let (client, peer) = listener.accept().await?;
            let (name, stream) = sniff(client).await?;
            let current = registry
                .watch_route(&name)?
                .context("unregistered visitor hostname")?;
            forward(stream, peer, &gate, current, None).await
        };
        for (backend, reply, moving) in [(&old, b'A', true), (&new, b'B', false)] {
            let server = async {
                let connection = backend.accept().await.context("server closed")?.await?;
                assert_eq!(connection.remote_id(), gate.id());
                assert_eq!(connection.alpn(), HTTP_ALPN);
                let (send, recv) = connection.accept_bi().await?;
                let mut stream = BufReader::new(io::join(recv, send));
                let mut line = String::new();
                stream.read_line(&mut line).await?;
                let metadata = serde_json::from_str::<serde_json::Value>(&line)?;
                let mut stream = acceptor.accept(stream).await?;
                assert_eq!(stream.get_ref().1.server_name(), Some(host.as_str()));
                let mut request = [0; 4];
                stream.read_exact(&mut request).await?;
                assert_eq!(&request, b"ping");
                stream.write_all(&[reply]).await?;
                stream.flush().await?;
                if moving {
                    let result = stream.read(&mut request).await;
                    assert!(
                        matches!(result, Ok(0) | Err(_)),
                        "old endpoint received more visitor bytes"
                    );
                } else {
                    stream.shutdown().await?;
                    connection.closed().await;
                }
                Ok::<_, anyhow::Error>(metadata)
            };
            let visitor = async {
                let tcp = TcpStream::connect(listener.local_addr()?).await?;
                let peer = tcp.local_addr()?;
                let mut stream = connector.connect(host.clone().try_into()?, tcp).await?;
                stream.write_all(b"ping").await?;
                stream.flush().await?;
                let mut response = [0];
                stream.read_exact(&mut response).await?;
                assert_eq!(response, [reply]);
                if moving {
                    register(new.id(), 2).await?;
                    let _ = stream.write_all(b"after move").await;
                } else {
                    stream.shutdown().await?;
                }
                Ok::<_, anyhow::Error>(peer)
            };
            let (routed, received, connected) =
                tokio::time::timeout(Duration::from_secs(15), async {
                    tokio::join!(gateway(), server, visitor)
                })
                .await?;
            if moving {
                assert_eq!(routed.unwrap_err().to_string(), "registered route changed");
            } else {
                routed?;
            }
            assert_eq!(received?, serde_json::json!({"remoteAddr": connected?}));
        }
        gate.close().await;
        old.close().await;
        new.close().await;
        Ok(())
    }
}
