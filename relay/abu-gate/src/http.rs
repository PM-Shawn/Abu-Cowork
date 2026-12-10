use std::{convert::Infallible, net::IpAddr, path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Method, Request, Response, body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use iroh::EndpointId;
use serde_json::{Value, json};
use tokio::{io::{AsyncRead, AsyncWrite, AsyncWriteExt}, process::Command, time::timeout};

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
            .args(["-v", "-k"])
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

async fn manage(req: Request<Incoming>, registry: Arc<Registry>, dns: &DnsUpdate) -> Reply {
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
    let applied = tokio::task::spawn_blocking(move || registry.apply(&request, kind))
        .await.expect("registry worker panicked");
    match applied {
        Ok(Applied::Ok) => reply(200, json!({})),
        Ok(Applied::Channel { .. } | Applied::Revoke { .. }) => {
            unreachable!("pair operations use the pairing listener")
        }
        Ok(Applied::Domain { gate_endpoint_id }) => reply(200, json!({"gateEndpointId":gate_endpoint_id})),
        Ok(Applied::Dns { name, value, remove }) => {
            match timeout(Duration::from_secs(15), dns.submit(&name, &value, remove)).await {
                Ok(Ok(())) => reply(200, json!({})),
                _ => reply(502, json!({"error":"authoritative DNS update failed"})),
            }
        }
        Err(error) => reply(error.status(), json!({"error":error.to_string()})),
    }
}

pub async fn serve<S>(stream: S, registry: Arc<Registry>, dns: Option<Arc<DnsUpdate>>) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let service = service_fn(|req| async {
        let response = match &dns {
            Some(config) => manage(req, registry.clone(), config).await,
            None => acl(req, registry.clone()).await,
        };
        Ok::<_, Infallible>(response)
    });
    http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10))
        .max_buf_size(16384)
        .keep_alive(false)
        .serve_connection(TokioIo::new(stream), service)
        .await?;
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

    async fn post(registry: Arc<Registry>, dns: Option<Arc<DnsUpdate>>, path: &str, key: EndpointId, body: Value) -> (u16, Value) {
        let (client, server) = tokio::io::duplex(4096);
        let serving = tokio::spawn(serve(server, registry, dns));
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
        let query = || post(registry.clone(), None, "/relay-auth", device, Value::Null);
        assert_eq!(query().await, (200, json!(false)));
        for (nonce, path, action, allowed) in [
            (1, "/v1/servers", json!({"type":"registerServer"}), false),
            (2, "/v1/devices/add", json!({"type":"addDevice","endpointId":device.to_z32()}), true),
            (3, "/v1/devices/remove", json!({"type":"removeDevice","endpointId":device.to_z32()}), false),
        ] {
            let body = json!(signed(&owner, zone, 42, nonce, action));
            assert_eq!(post(registry.clone(), None, path, device, body.clone()).await.0, 404);
            assert_eq!(post(registry.clone(), Some(dns.clone()), path, device, body).await.0, 200);
            assert_eq!(query().await, (200, json!(allowed)));
        }
        assert_eq!(post(registry, Some(dns), "/relay-auth", device, Value::Null).await.0, 404);
    }
}
