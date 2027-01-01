use std::{convert::Infallible, net::IpAddr, path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Method, Request, Response, body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use iroh::EndpointId;
use serde_json::{Value, json};
use tokio::{io::{AsyncRead, AsyncWrite, AsyncWriteExt}, process::Command, sync::{mpsc, oneshot}, time::timeout};

use crate::registry::{ActionKind, Applied, Registry, SignedRequest};

pub struct DnsUpdate {
    pub server: IpAddr,
    pub zone: String,
    pub key_file: PathBuf,
}

// All request-derived fields here have passed Registry's ownership and alphabet checks.
fn update_script(server: &str, zone: &str, name: &str, value: &str, remove: bool) -> String {
    let change = if remove {
        format!("delete {name}. TXT \"{value}\"")
    } else {
        format!("add {name}. 60 TXT \"{value}\"")
    };
    format!("server {server}\nzone {zone}.\nupdate {change}\nsend\n")
}

impl DnsUpdate {
    async fn submit(&self, name: &str, value: &str, remove: bool) -> Result<()> {
        let mut child = Command::new("nsupdate")
            .args(["-v", "-t", "15", "-k"])
            .arg(&self.key_file)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut stdin = child.stdin.take().context("nsupdate stdin")?;
        let script = update_script(&self.server.to_string(), &self.zone, name, value, remove);
        stdin.write_all(script.as_bytes()).await?;
        drop(stdin);
        ensure!(child.wait().await?.success(), "DNS update refused");
        Ok(())
    }
}

fn relay_identity<B>(request: &Request<B>) -> Result<EndpointId> {
    let id = request.headers().get("x-iroh-endpoint-id")
        .context("missing endpoint id")?.to_str()?;
    ensure!(
        id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit()),
        "expected hexadecimal endpoint id"
    );
    Ok(id.parse()?)
}

type Reply = Response<Full<Bytes>>;

fn reply(status: u16, body: Value) -> Reply {
    Response::builder().status(status).header("content-type", "application/json")
        .body(Full::new(Bytes::from(body.to_string()))).expect("valid response")
}

async fn acl<B>(req: Request<B>, registry: Arc<Registry>) -> Reply {
    if req.method() != Method::POST || req.uri().path() != "/relay-auth" {
        return reply(404, json!(false));
    }
    let Ok(id) = relay_identity(&req) else {
        return reply(400, json!(false));
    };
    match tokio::task::spawn_blocking(move || registry.allowed(&id))
        .await.expect("registry worker panicked")
    {
        Ok(allowed) => reply(200, json!(allowed)),
        Err(_) => reply(500, json!(false)),
    }
}

async fn manage(req: Request<Incoming>, registry: Arc<Registry>, dns: Arc<DnsUpdate>) -> Reply {
    let kind = match (req.method(), req.uri().path()) {
        (&Method::POST, "/v1/servers") => ActionKind::RegisterServer,
        (&Method::POST, "/v1/devices/add") => ActionKind::AddDevice,
        (&Method::POST, "/v1/devices/remove") => ActionKind::RemoveDevice,
        (&Method::POST, "/v1/domains") => ActionKind::RegisterDomain,
        (&Method::POST, "/v1/acme") => ActionKind::Acme,
        _ => return reply(404, json!({"error":"unknown operation"})),
    };
    let body = Limited::new(req.into_body(), 16384);
    let Ok(Ok(bytes)) = timeout(Duration::from_secs(10), body.collect()).await else {
        return reply(400, json!({"error":"invalid request body"}));
    };
    let Ok(request) = serde_json::from_slice::<SignedRequest>(&bytes.to_bytes()) else {
        return reply(400, json!({"error":"invalid signed request"}));
    };
    execute(registry, request, kind, async |name, value, remove| {
        dns.submit(&name, &value, remove).await
    }).await
}

pub(crate) async fn execute(
    registry: Arc<Registry>, request: SignedRequest, kind: ActionKind,
    update: impl AsyncFnOnce(String, String, bool) -> Result<()>,
) -> Reply {
    let verifier = registry.clone();
    let verified = tokio::task::spawn_blocking(move || verifier.verify(&request, kind))
        .await.expect("verification worker panicked");
    let verified = match verified {
        Ok(verified) => verified,
        Err(error) => return reply(error.status(), json!({"error":error.to_string()})),
    };
    let operations = verified.host().map(|host| registry.host_operations(host));
    let _host = match &operations {
        Some(host) => Some(host.enter(kind).await),
        None => None,
    };
    let applied = tokio::task::spawn_blocking(move || registry.apply_verified(verified))
        .await.expect("registry worker panicked");
    match applied {
        Ok(Applied::Ok) => reply(200, json!({})),
        Ok(Applied::Channel { .. } | Applied::Revoke { .. }) => {
            unreachable!("pair operations use the pairing listener")
        }
        Ok(Applied::Domain { gate_endpoint_id, previous }) => {
            if let Some(previous) = previous { previous.closed().await; }
            reply(200, json!({"gateEndpointId":gate_endpoint_id}))
        }
        Ok(Applied::Dns { name, value, remove }) => {
            match update(name, value, remove).await {
                Ok(()) => reply(200, json!({})),
                Err(_) => reply(502, json!({"error":"authoritative DNS update failed"})),
            }
        }
        Err(error) => reply(error.status(), json!({"error":error.to_string()})),
    }
}

pub async fn serve<S>(mut stream: S, registry: Arc<Registry>, dns: Option<Arc<DnsUpdate>>) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    // Keep the admitted stream and its operation alive together, including after a disconnect.
    let (requests, mut pending) = mpsc::channel::<(Request<Incoming>, oneshot::Sender<Reply>)>(1);
    let service = service_fn(move |req| {
        let requests = requests.clone();
        async move {
            let (reply, response) = oneshot::channel();
            requests.send((req, reply)).await.expect("request handler is active");
            Ok::<_, Infallible>(response.await.expect("request handler returned a reply"))
        }
    });
    let handle = async move {
        if let Some((req, reply)) = pending.recv().await {
            let response = match dns {
                Some(config) => manage(req, registry, config).await,
                None => acl(req, registry).await,
            };
            let _ = reply.send(response);
        };
    };
    let connection = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10))
        .max_buf_size(16384)
        .keep_alive(false)
        .serve_connection(TokioIo::new(&mut stream), service);
    let (connection, ()) = tokio::join!(connection, handle);
    connection?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::test_support::signed;
    use hyper::client::conn::http1::handshake;
    use iroh::SecretKey;
    use std::path::Path;

    #[test]
    fn relay_callout_accepts_the_upstream_header_encoding() {
        let id = SecretKey::from_bytes(&[21; 32]).public();
        let request = Request::post("/relay-auth")
            .header("X-Iroh-Endpoint-Id", id.to_string())
            .body(()).unwrap();
        assert_eq!(relay_identity(&request).unwrap(), id);
        let incomplete = Request::post("/relay-auth").body(()).unwrap();
        assert!(relay_identity(&incomplete).is_err());
    }

    #[test]
    fn dns_cleanup_deletes_only_the_authorized_txt_value() {
        let command = update_script("192.0.2.1", "gate.example", "_acme-challenge.host.gate.example", "abc", true);
        assert_eq!(command, "server 192.0.2.1\nzone gate.example.\nupdate delete _acme-challenge.host.gate.example. TXT \"abc\"\nsend\n");
    }

    async fn post(admission: &crate::Admission, registry: Arc<Registry>, dns: Option<Arc<DnsUpdate>>, path: &str, key: EndpointId, body: Value) -> (u16, Value) {
        let (client, server) = tokio::io::duplex(4096);
        let serving = match dns {
            Some(config) => {
                let admitted = admission.accept(server, [192, 0, 2, 2].into()).unwrap();
                tokio::spawn(serve(admitted, registry, Some(config)))
            }
            None => tokio::spawn(serve(server, registry, None)),
        };
        let (mut sender, connection) = handshake(TokioIo::new(client)).await.unwrap();
        let driving = tokio::spawn(connection);
        let request = Request::post(path).header("host", "gate.example")
            .header("x-iroh-endpoint-id", key.to_string())
            .body(Full::new(Bytes::from(body.to_string()))).unwrap();
        let response = sender.send_request(request).await.unwrap();
        let status = response.status().as_u16();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        driving.await.unwrap().unwrap();
        serving.await.unwrap().unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test(start_paused = true)]
    async fn public_device_changes_control_the_private_relay_callout() {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
        std::fs::create_dir_all(&scratch).unwrap();
        let dir = tempfile::tempdir_in(scratch).unwrap();
        let owner = SecretKey::from_bytes(&[2; 32]);
        let device = SecretKey::from_bytes(&[3; 32]).public();
        let gate = SecretKey::from_bytes(&[4; 32]).public();
        let zone = "link.example";
        let registry = Arc::new(Registry::open(dir.path(), zone, gate, Arc::new(|| 42)).unwrap());
        let dns = Arc::new(DnsUpdate { server: "192.0.2.1".parse().unwrap(), zone: zone.into(), key_file: dir.path().join("tsig") });
        let admission = crate::Admission::new(2, 1);
        let busy = [192, 0, 2, 1].into();
        let _first = admission.accept((), busy).unwrap();
        assert!(admission.accept((), busy).is_err());
        let query = || post(&admission, registry.clone(), None, "/relay-auth", device, Value::Null);
        assert_eq!(query().await, (200, json!(false)));
        for (nonce, path, action, allowed) in [
            (1, "/v1/servers", json!({"type":"registerServer"}), false),
            (2, "/v1/devices/add", json!({"type":"addDevice","endpointId":device.to_z32()}), true),
            (3, "/v1/devices/remove", json!({"type":"removeDevice","endpointId":device.to_z32()}), false),
        ] {
            let body = json!(signed(&owner, zone, 42, nonce, action));
            assert_eq!(post(&admission, registry.clone(), None, path, device, body.clone()).await.0, 404);
            assert_eq!(post(&admission, registry.clone(), Some(dns.clone()), path, device, body).await.0, 200);
            assert_eq!(query().await, (200, json!(allowed)));
        }
        assert_eq!(post(&admission, registry, Some(dns), "/relay-auth", device, Value::Null).await.0, 404);
    }

    struct Host {
        _dir: tempfile::TempDir,
        registry: Arc<Registry>,
        key: SecretKey,
        host: String,
    }

    impl Host {
        fn new() -> Self {
            let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
            std::fs::create_dir_all(&root).unwrap();
            let dir = tempfile::tempdir_in(root).unwrap();
            let key = SecretKey::from_bytes(&[1; 32]);
            let registry = Arc::new(Registry::open(dir.path(), "example.test", key.public(), Arc::new(|| 42)).unwrap());
            let host = crate::registry::domain_for(&key.public(), "example.test");
            Self { _dir: dir, registry, key, host }
        }

        async fn register(&self, generation: u8) -> Reply {
            let id = SecretKey::from_bytes(&[generation; 32]).public();
            let action = json!({"type":"registerDomain","endpointId":id.to_z32(),"host":self.host,"generation":generation});
            execute(self.registry.clone(), signed(&self.key, "example.test", 42, generation, action),
                ActionKind::RegisterDomain, async |_, _, _| unreachable!()).await
        }

        fn dns(&self, nonce: u8) -> SignedRequest {
            signed(&self.key, "example.test", 42, nonce, json!({"type":"acme","generation":1,
                "host":self.host,"value":data_encoding::BASE64URL_NOPAD.encode(&[1;32]),"remove":false}))
        }
    }

    #[tokio::test(start_paused = true)]
    async fn generation_ack_waits_for_parked_writer() {
        use tokio::io::AsyncReadExt;
        let host = Host::new();
        assert_eq!(host.register(1).await.status(), 200);
        let old = host.registry.watch_route(&host.host).unwrap().unwrap();
        let mut observer = old.clone();
        let (mut sink, mut reader) = tokio::io::duplex(1);
        let mut write = Box::pin(crate::forward::while_current(old, async move {
            sink.write_all(b"ab").await?;
            Ok(())
        }));
        let mut byte = [0];
        tokio::select! {
            biased;
            _ = &mut write => panic!("writer should be waiting"),
            result = reader.read_exact(&mut byte) => { result.unwrap(); }
        }
        assert_eq!(&byte, b"a");
        let mut change = Box::pin(host.register(2));
        tokio::select! {
            biased;
            _ = &mut change => panic!("acknowledged before the parked writer stopped"),
            result = observer.changed() => { result.unwrap(); }
        }
        drop(observer);
        assert_eq!(host.registry.watch_route(&host.host).unwrap().unwrap().borrow().generation, 2);
        assert!(timeout(Duration::from_secs(1), &mut change).await.is_err());
        assert_eq!(write.await.unwrap_err().to_string(), "registered route changed");
        assert_eq!(reader.read(&mut byte).await.unwrap(), 0);
        assert_eq!(change.await.status(), 200);
    }

    #[tokio::test(start_paused = true)]
    async fn generation_waits_for_dns_and_rejects_queued_old_update() {
        let host = Host::new();
        assert_eq!(host.register(1).await.status(), 200);
        let (started, mut running) = tokio::sync::oneshot::channel();
        let (finish, release) = tokio::sync::oneshot::channel();
        let mut dns = Box::pin(execute(host.registry.clone(), host.dns(10), ActionKind::Acme,
            async move |_, _, _| { started.send(()).unwrap(); release.await.unwrap(); Ok(()) }));
        tokio::select! {
            _ = &mut dns => panic!("DNS update should be waiting"),
            result = &mut running => { result.unwrap(); }
        }
        let mut stale = Box::pin(execute(host.registry.clone(), host.dns(11), ActionKind::Acme,
            async |_, _, _| panic!("stale DNS update started")));
        assert!(timeout(Duration::from_secs(1), &mut stale).await.is_err());
        let mut change = Box::pin(host.register(2));
        assert!(timeout(Duration::from_secs(1), &mut change).await.is_err());
        finish.send(()).unwrap();
        let (dns, change, stale) = tokio::join!(dns, change, stale);
        assert_eq!(dns.status(), 200);
        assert_eq!(change.status(), 200);
        assert_eq!(stale.status(), 409);
    }
}
