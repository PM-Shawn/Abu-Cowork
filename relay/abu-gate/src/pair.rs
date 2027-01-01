use crate::registry::{ActionKind, Applied, Registry, SignedRequest};
use anyhow::{Context, Result, bail, ensure};
use atomic_write_file::AtomicWriteFile;
use fs2::FileExt;
use iroh::EndpointId;
use rand::Rng;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::{self, File};
use std::io::ErrorKind;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Semaphore, oneshot, watch};
use tokio::time::timeout;

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TTL: i64 = 600;
const DAY: i64 = 86400;
const MAX_FRAME: usize = 16 * 1024;
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECTION_LIMIT: usize = 1024;
const FAILURE_RETENTION: i64 = 7200;
static PAIR_BASE64: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\z").unwrap()
});
type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Clone, Copy)]
pub enum Group {
    Cn,
    Global,
    SelfHosted,
}

impl Group {
    fn count(self) -> u32 {
        match self {
            Self::SelfHosted => 1 << 20,
            _ => 1 << 19,
        }
    }

    fn channel(self, index: u32) -> String {
        let number = match self {
            Self::Global => index + (1 << 19),
            _ => index,
        };
        [15, 10, 5, 0]
            .map(|shift| ALPHABET[((number >> shift) & 31) as usize] as char)
            .into_iter()
            .collect()
    }
}

pub(crate) fn valid_channel(channel: &str) -> bool {
    channel.len() == 4 && channel.bytes().all(|ch| ALPHABET.contains(&ch))
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
enum Opening {
    Join { channel: String },
    Register { request: SignedRequest },
    Revoke { request: SignedRequest },
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
enum Exchange {
    Spake2 { message: String },
    Confirm { confirmation: String },
    Sealed { nonce: String, ciphertext: String },
}

impl Exchange {
    fn validate(&self) -> Result<()> {
        let fields: &[&str] = match self {
            Self::Spake2 { message } => &[message],
            Self::Confirm { confirmation } => &[confirmation],
            Self::Sealed { nonce, ciphertext } => &[nonce, ciphertext],
        };
        for value in fields {
            ensure!(
                !value.is_empty() && PAIR_BASE64.is_match(value),
                "invalid pair base64"
            );
        }
        Ok(())
    }
}

async fn read_frame<R: AsyncRead + Unpin>(stream: &mut R) -> Result<Option<Vec<u8>>> {
    let mut prefix = [0; 4];
    if stream.read(&mut prefix[..1]).await? == 0 {
        return Ok(None);
    }
    stream.read_exact(&mut prefix[1..]).await?;
    let length = u32::from_be_bytes(prefix) as usize;
    ensure!((1..=MAX_FRAME).contains(&length), "invalid pair frame length");
    let mut bytes = vec![0; length];
    stream.read_exact(&mut bytes).await?;
    Ok(Some(bytes))
}

async fn write_frame<W: AsyncWrite + Unpin>(stream: &mut W, payload: &[u8]) -> Result<()> {
    stream.write_u32(payload.len().try_into()?).await?;
    stream.write_all(payload).await?;
    stream.flush().await?;
    Ok(())
}

async fn forward<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    input: &mut R,
    output: &mut W,
) -> Result<bool> {
    let mut sent_sealed = false;
    while let Some(bytes) = read_frame(input).await? {
        let exchange: Exchange = serde_json::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("invalidPairExchange"))?;
        exchange.validate()?;
        write_frame(output, &bytes).await?;
        sent_sealed |= matches!(exchange, Exchange::Sealed { .. });
    }
    output.shutdown().await?;
    Ok(sent_sealed)
}

trait PairStream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> PairStream for T {}
type Stream = Box<dyn PairStream>;
type ServerSlot = oneshot::Sender<oneshot::Sender<(Stream, Registration)>>;

struct Waiting {
    owner: EndpointId,
    registered_at: i64,
    slot: Option<ServerSlot>,
    active: Option<watch::Sender<bool>>,
}

enum Claim {
    Online { slot: ServerSlot, expires_at: i64 },
    Offline,
    Unavailable,
}

#[derive(Serialize, Deserialize)]
struct History {
    owner: Option<EndpointId>,
    registered_at: i64,
    used_at: Option<i64>,
}

impl History {
    fn read(path: &Path) -> Result<Option<Self>> {
        match File::open(path) {
            Ok(file) => Ok(Some(serde_json::from_reader(file)?)),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
    }

    fn write(&self, path: &Path) -> Result<()> {
        let mut file = AtomicWriteFile::open(path)?;
        serde_json::to_writer(&mut file, self)?;
        file.commit()?;
        Ok(())
    }

    fn reusable_at(&self) -> i64 {
        self.used_at.unwrap_or(self.registered_at + TTL) + DAY
    }

    fn can_join(&self, now: i64) -> bool {
        self.used_at.is_none() && now < self.registered_at + TTL
    }
}

#[derive(Default)]
struct SourceLimit {
    attempts: VecDeque<i64>,
    failures: u8,
    failure_expires_at: i64,
    blocked_until: i64,
    active: usize,
    expires_at: i64,
}

impl SourceLimit {
    fn expire_failures(&mut self, now: i64) {
        if now >= self.failure_expires_at {
            self.failures = 0;
            self.failure_expires_at = 0;
        }
    }

    fn admit(&mut self, now: i64) -> bool {
        self.expire_failures(now);
        if now < self.blocked_until {
            return false;
        }
        while self.attempts.front().is_some_and(|time| *time <= now - 60) {
            self.attempts.pop_front();
        }
        if self.attempts.len() == 5 {
            return false;
        }
        self.attempts.push_back(now);
        true
    }

    fn failed(&mut self, now: i64) {
        self.expire_failures(now);
        self.failures = self.failures.saturating_add(1);
        self.failure_expires_at = now.saturating_add(FAILURE_RETENTION);
        if self.failures >= 5 {
            let delay = (60_i64 << (self.failures - 5).min(6)).min(3600);
            self.blocked_until = now + delay;
        }
    }
}

struct Limits {
    sources: HashMap<IpAddr, SourceLimit>,
    capacity: usize,
    expires: BTreeSet<(i64, IpAddr)>,
}

impl Limits {
    fn new(capacity: usize) -> Self {
        Self { capacity, sources: HashMap::new(), expires: BTreeSet::new() }
    }

    fn admit(&mut self, source: IpAddr, now: i64) -> Result<bool> {
        while let Some(&(expiry, ip)) = self.expires.first() {
            if expiry > now { break; }
            self.expires.pop_first();
            self.sources.remove(&ip);
        }
        ensure!(self.sources.contains_key(&source) || self.sources.len() < self.capacity, "pairSourceTableFull");
        let limit = self.sources.entry(source).or_default();
        if !limit.admit(now) { return Ok(false); }
        self.expires.remove(&(limit.expires_at, source));
        limit.active += 1;
        Ok(true)
    }

    fn finish(&mut self, source: IpAddr, now: i64, failed: bool) {
        let limit = self.sources.get_mut(&source).expect("admitted source");
        if failed { limit.failed(now); }
        limit.active -= 1;
        if limit.active == 0 {
            let last_attempt = limit.attempts.back().expect("admitted attempt");
            limit.expires_at = last_attempt.saturating_add(60)
                .max(limit.failure_expires_at).max(limit.blocked_until);
            self.expires.insert((limit.expires_at, source));
        }
    }
}

struct Attempt<'a> {
    service: &'a PairService,
    source: IpAddr,
    failed: bool,
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        self.service.0.limits.lock().unwrap().finish(self.source, (self.service.0.clock)(), self.failed);
    }
}

struct Inner {
    group: Group,
    clock: Clock,
    registry: Arc<Registry>,
    history: PathBuf,
    _lock: File,
    waiting: Mutex<HashMap<String, Waiting>>,
    limits: Mutex<Limits>,
    openings: Semaphore,
    registrations: Semaphore,
    revocations: Semaphore,
    joins: Semaphore,
}

#[derive(Clone)]
pub struct PairService(Arc<Inner>);

impl PairService {
    pub fn open(group: Group, dir: &Path, registry: Arc<Registry>, source_limit: usize) -> Result<Self> {
        Self::with_capacity(group, dir, registry, Arc::new(|| {
            SystemTime::now().duration_since(UNIX_EPOCH).expect("invalid system clock").as_secs() as i64
        }), source_limit)
    }

    #[cfg(test)]
    fn with_clock(group: Group, dir: &Path, registry: Arc<Registry>, clock: Clock) -> Result<Self> {
        Self::with_capacity(group, dir, registry, clock, 65536)
    }

    fn with_capacity(group: Group, dir: &Path, registry: Arc<Registry>, clock: Clock, capacity: usize) -> Result<Self> {
        let history = dir.join("pair-channels");
        fs::create_dir_all(&history)?;
        let lock = File::options().create(true).truncate(false).read(true).write(true)
            .open(history.join("pair.lock"))?;
        lock.try_lock_exclusive().context("pair history already in use")?;
        Ok(Self(Arc::new(Inner {
            group, clock, registry, history, _lock: lock,
            waiting: Mutex::default(), limits: Mutex::new(Limits::new(capacity)),
            openings: Semaphore::new(CONNECTION_LIMIT),
            registrations: Semaphore::new(CONNECTION_LIMIT),
            revocations: Semaphore::new(CONNECTION_LIMIT),
            joins: Semaphore::new(CONNECTION_LIMIT),
        })))
    }

    fn path(&self, channel: &str) -> PathBuf {
        self.0.history.join(&channel[..2]).join(channel)
    }

    fn allocate_from(&self, start: u32, now: i64, owner: EndpointId, slot: ServerSlot) -> Result<String> {
        let mut waiting = self.0.waiting.lock().unwrap();
        let count = self.0.group.count();
        let pending = waiting.values().filter(|w| w.owner == owner && w.registered_at + TTL > now
            && w.slot.as_ref().is_some_and(|slot| !slot.is_closed()));
        ensure!(pending.count() < 4, "signerChannelCapacityReached");
        for offset in 0..count {
            let channel = self.0.group.channel((start + offset) % count);
            let path = self.path(&channel);
            if waiting.contains_key(&channel) || History::read(&path)?.is_some_and(|entry| entry.reusable_at() > now) {
                continue;
            }
            fs::create_dir_all(path.parent().unwrap())?;
            History { owner: Some(owner), registered_at: now, used_at: None }.write(&path)?;
            waiting.insert(channel.clone(), Waiting { owner, registered_at: now, slot: Some(slot), active: None });
            return Ok(channel);
        }
        bail!("no pairing channels available");
    }

    fn claim(&self, channel: &str, now: i64) -> Result<Claim> {
        ensure!(valid_channel(channel), "invalid channel number");
        let mut waiting = self.0.waiting.lock().unwrap();
        let path = self.path(channel);
        let Some(history) = History::read(&path)? else {
            return Ok(Claim::Unavailable);
        };
        if !history.can_join(now) {
            return Ok(Claim::Unavailable);
        }
        let Some(peer) = waiting.get_mut(channel) else {
            return Ok(Claim::Offline);
        };
        let Some(slot) = peer.slot.take() else {
            return Ok(Claim::Unavailable);
        };
        if slot.is_closed() {
            waiting.remove(channel);
            return Ok(Claim::Offline);
        }
        Ok(Claim::Online { slot, expires_at: history.registered_at + TTL })
    }

    fn expire_waiter(&self, channel: &str, registered_at: i64) {
        let mut waiting = self.0.waiting.lock().unwrap();
        if waiting.get(channel).is_some_and(|entry| entry.registered_at == registered_at) {
            waiting.remove(channel);
        }
    }

    fn revoke(&self, request: &SignedRequest) -> Result<Option<watch::Sender<bool>>> {
        let Applied::Revoke { owner, channel } =
            self.0.registry.apply(request, ActionKind::RevokeChannel)?
        else {
            bail!("expected a verified channel revocation");
        };
        let mut waiting = self.0.waiting.lock().unwrap();
        let path = self.path(&channel);
        let mut history = History::read(&path)?.context("channel revocation denied")?;
        ensure!(history.owner == Some(owner), "channel revocation denied");
        if history.used_at.is_none() {
            history.used_at = Some((self.0.clock)());
            history.write(&path)?;
        }
        if let Some(cancel) = waiting.get(&channel).and_then(|entry| entry.active.as_ref()) {
            cancel.send_replace(true);
            return Ok(Some(cancel.clone()));
        }
        waiting.remove(&channel);
        Ok(None)
    }

    pub async fn serve<S>(&self, mut stream: S, source: IpAddr) -> Result<()>
    where
        S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        let opening = self.0.openings.try_acquire().context("pair opening capacity reached")?;
        let Some(bytes) = timeout(FIRST_FRAME_TIMEOUT, read_frame(&mut stream)).await?? else {
            return Ok(());
        };
        match serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalidPairOpening"))? {
            Opening::Join { channel } => {
                let mut stream: Stream = Box::new(stream);
                let Ok(_join) = self.0.joins.try_acquire() else {
                    write_status(&mut stream, "unavailable").await?;
                    timeout(FIRST_FRAME_TIMEOUT, stream.shutdown()).await??;
                    return Ok(());
                };
                drop(opening);
                self.join(stream, source, channel).await
            }
            Opening::Register { request } => {
                let _registration = self.0.registrations.try_acquire()
                    .context("pair registration capacity reached")?;
                drop(opening);
                self.register(Box::new(stream), request).await
            }
            Opening::Revoke { request } => {
                let _revocation = self.0.revocations.try_acquire()
                    .context("pair revocation capacity reached")?;
                drop(opening);
                let gate = self.clone();
                if let Some(cancel) = tokio::task::spawn_blocking(move || gate.revoke(&request)).await?? {
                    cancel.closed().await;
                }
                timeout(FIRST_FRAME_TIMEOUT, write_frame(&mut stream, br#"{"t":"revoked"}"#)).await??;
                timeout(FIRST_FRAME_TIMEOUT, stream.shutdown()).await??;
                Ok(())
            }
        }
    }

    async fn register(&self, mut stream: Stream, request: SignedRequest) -> Result<()> {
        let (slot, peer) = oneshot::channel();
        let gate = self.clone();
        let registration = tokio::task::spawn_blocking(move || -> Result<_> {
            let Applied::Channel { owner } =
                gate.0.registry.apply(&request, ActionKind::RegisterChannel)?
            else {
                bail!("expected a verified channel registration");
            };
            let now = (gate.0.clock)();
            let start = rand::thread_rng().gen_range(0..gate.0.group.count());
            let channel = gate.allocate_from(start, now, owner, slot)?;
            Ok(Registration { gate, channel, registered_at: now })
        }).await??;
        let reply = serde_json::to_vec(&serde_json::json!({"t":"registered","channel":registration.channel}))?;
        timeout(FIRST_FRAME_TIMEOUT, write_frame(&mut stream, &reply)).await??;
        let mut pending = [0];
        let remaining = (registration.registered_at + TTL - (self.0.clock)()).max(0) as u64;
        tokio::select! {
            biased;
            count = stream.read(&mut pending) => {
                ensure!(count? == 0, "unexpected server data before join");
                stream.shutdown().await?;
            }
            _ = tokio::time::sleep(Duration::from_secs(remaining)) => stream.shutdown().await?,
            peer = peer => {
                if let Ok(peer) = peer {
                    let _ = peer.send((stream, registration));
                } else {
                    timeout(FIRST_FRAME_TIMEOUT, stream.shutdown()).await??;
                }
            }
        }
        Ok(())
    }

    async fn join(&self, mut stream: Stream, source: IpAddr, channel: String) -> Result<()> {
        let now = (self.0.clock)();
        let admitted = self.0.limits.lock().unwrap().admit(source, now);
        if !matches!(admitted, Ok(true)) {
            write_status(&mut stream, "unavailable").await?;
            stream.shutdown().await?;
            return admitted.map(|_| ());
        }
        let mut attempt = Attempt { service: self, source, failed: true };
        let result = self.join_admitted(stream, channel).await;
        attempt.failed = !matches!(result, Ok(true));
        result.map(|_| ())
    }

    async fn join_admitted(&self, mut stream: Stream, channel: String) -> Result<bool> {
        let gate = self.clone();
        let number = channel.clone();
        let claim = tokio::task::spawn_blocking(move || gate.claim(&number, (gate.0.clock)()))
            .await??;
        let state = match claim {
            Claim::Unavailable => "unavailable",
            Claim::Offline => "offline",
            Claim::Online { slot, expires_at } => {
                let (send, recv) = oneshot::channel();
                if slot.send(send).is_ok() && let Ok((peer, registration)) = recv.await {
                    if let Some(mut active) = tokio::task::spawn_blocking(move || registration.activate()).await?? {
                        let remaining = (expires_at - (self.0.clock)()).max(0) as u64;
                        return exchange(stream, peer, Duration::from_secs(remaining), &mut active.revoked).await;
                    }
                    "unavailable"
                } else {
                    let gate = self.clone();
                    let available = tokio::task::spawn_blocking(move || -> Result<_> {
                        Ok(History::read(&gate.path(&channel))?
                            .is_some_and(|history| history.can_join((gate.0.clock)())))
                    }).await??;
                    if available { "offline" } else { "unavailable" }
                }
            }
        };
        write_status(&mut stream, state).await?;
        stream.shutdown().await?;
        Ok(false)
    }
}

async fn exchange(
    client: Stream, server: Stream, remaining: Duration, revoked: &mut watch::Receiver<bool>,
) -> Result<bool> {
    let (mut client_read, mut client_write) = tokio::io::split(client);
    let (mut server_read, mut server_write) = tokio::io::split(server);
    let already_revoked = *revoked.borrow();
    write_status(&mut client_write, if already_revoked { "unavailable" } else { "waiting" }).await?;
    if !already_revoked {
        let relay = async {
            let (client_sealed, server_sealed) = tokio::try_join!(
                forward(&mut client_read, &mut server_write),
                forward(&mut server_read, &mut client_write)
            )?;
            Ok(client_sealed && server_sealed)
        };
        tokio::select! {
            biased;
            _ = revoked.changed() => {}
            result = timeout(remaining, relay) => return result?,
        }
    }
    // Attempt TLS close notifications only while each writer can make immediate progress.
    let _ = timeout(Duration::ZERO, async {
        tokio::join!(client_write.shutdown(), server_write.shutdown())
    }).await;
    Ok(false)
}

async fn write_status<W: AsyncWrite + Unpin>(stream: &mut W, state: &str) -> Result<()> {
    let status = serde_json::to_vec(&serde_json::json!({"t":"status","state":state}))?;
    timeout(FIRST_FRAME_TIMEOUT, write_frame(stream, &status)).await??;
    Ok(())
}

struct Registration {
    gate: PairService,
    channel: String,
    registered_at: i64,
}

struct ActiveExchange {
    _registration: Registration,
    revoked: watch::Receiver<bool>,
}

impl Registration {
    fn activate(self) -> Result<Option<ActiveExchange>> {
        let mut waiting = self.gate.0.waiting.lock().unwrap();
        let now = (self.gate.0.clock)();
        let path = self.gate.path(&self.channel);
        let mut history = History::read(&path)?.context("missing channel history")?;
        if history.registered_at != self.registered_at || !history.can_join(now) {
            return Ok(None);
        }
        let entry = waiting.get_mut(&self.channel).context("missing channel reservation")?;
        history.used_at = Some(now);
        history.write(&path)?;
        let (cancel, revoked) = watch::channel(false);
        entry.active = Some(cancel);
        drop(waiting);
        Ok(Some(ActiveExchange { _registration: self, revoked }))
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.gate.expire_waiter(&self.channel, self.registered_at);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::test_support::signed;
    use iroh::SecretKey;
    use serde_json::{Value, json};
    use tempfile::TempDir;
    use tokio::io::{DuplexStream, duplex};
    use tokio::task::JoinHandle;

    const NOW: i64 = 1_800_000_000;
    const ZONE: &str = "relay.example";

    struct Fixture {
        dir: TempDir,
        registry: Arc<Registry>,
        clock: Clock,
        gate: PairService,
        key: SecretKey,
    }

    impl Fixture {
        fn new(group: Group) -> Self {
            let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
            std::fs::create_dir_all(&scratch).unwrap();
            let dir = tempfile::tempdir_in(scratch).unwrap();
            let start = tokio::time::Instant::now();
            let clock: Clock = Arc::new(move || NOW + start.elapsed().as_secs() as i64);
            let key = SecretKey::from_bytes(&[7; 32]);
            let registry = Arc::new(
                Registry::open(dir.path(), ZONE, key.public(), clock.clone()).unwrap(),
            );
            let gate = PairService::with_clock(group, dir.path(), registry.clone(), clock.clone())
                .unwrap();
            Self { dir, registry, clock, gate, key }
        }

        fn open(&self, source: u8) -> (DuplexStream, JoinHandle<Result<()>>) {
            let (client, stream) = duplex(65536);
            let gate = self.gate.clone();
            let task = tokio::spawn(async move {
                gate.serve(stream, [192, 0, 2, source].into()).await
            });
            (client, task)
        }

        fn request(&self, nonce: u8) -> Value {
            let request = signed(&self.key, ZONE, (self.clock)(), nonce, json!({"type":"registerChannel"}));
            json!({"t":"register","request":request})
        }

        fn revocation(&self, key: &SecretKey, channel: &str, nonce: u8) -> Value {
            let action = json!({"type":"revokeChannel","channel":channel});
            let request = signed(key, ZONE, (self.clock)(), nonce, action);
            json!({"t":"revoke","request":request})
        }

        async fn register(&self, nonce: u8) -> (String, DuplexStream, JoinHandle<Result<()>>) {
            let (mut stream, task) = self.open(1);
            send(&mut stream, &self.request(nonce)).await;
            let reply = receive(&mut stream).await;
            assert_eq!(reply["t"], "registered");
            (reply["channel"].as_str().unwrap().to_owned(), stream, task)
        }

        async fn join(&self, channel: &str, source: u8, expected: &str) -> DuplexStream {
            let (mut stream, _) = self.open(source);
            send(&mut stream, &json!({"t":"join","channel":channel})).await;
            assert_eq!(receive(&mut stream).await, json!({"t":"status","state":expected}));
            stream
        }
    }

    async fn send(stream: &mut (impl AsyncWrite + Unpin), message: &Value) {
        let bytes = serde_json::to_vec(message).unwrap();
        stream.write_u32(bytes.len() as u32).await.unwrap();
        stream.write_all(&bytes).await.unwrap();
    }

    async fn bytes(stream: &mut (impl AsyncRead + Unpin)) -> Vec<u8> {
        let mut bytes = vec![0; stream.read_u32().await.unwrap() as usize];
        stream.read_exact(&mut bytes).await.unwrap();
        bytes
    }

    async fn receive(stream: &mut (impl AsyncRead + Unpin)) -> Value {
        serde_json::from_slice(&bytes(stream).await).unwrap()
    }

    async fn eof(stream: &mut DuplexStream) {
        assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn malformed_opening_and_exchange_log_only_fixed_codes() {
        let f = Fixture::new(Group::Global);
        let (mut stream, task) = f.open(1);
        send(&mut stream, &json!({"t":"OPENING_MARKER"})).await;
        let error = task.await.unwrap().unwrap_err();
        let mut log = Vec::new();
        crate::log_connection_error(&mut log, &error).unwrap();
        let (channel, _server, _) = f.register(1).await;
        let (mut desktop, task) = f.open(2);
        send(&mut desktop, &json!({"t":"join","channel":channel})).await;
        assert_eq!(receive(&mut desktop).await["state"], "waiting");
        send(&mut desktop, &json!({"t":"confirm","EXCHANGE_MARKER":"AA=="})).await;
        let error = task.await.unwrap().unwrap_err();
        crate::log_connection_error(&mut log, &error).unwrap();
        let log = String::from_utf8(log).unwrap();
        assert!(!log.contains("OPENING_MARKER"));
        assert!(!log.contains("EXCHANGE_MARKER"));
        assert_eq!(log, "Connection ended: invalidPairOpening\nConnection ended: invalidPairExchange\n");
    }

    #[tokio::test(start_paused = true)]
    async fn signer_can_have_four_waiting_channels() {
        let f = Fixture::new(Group::Global);
        let mut waiting = Vec::new();
        for nonce in 1..=4 {
            waiting.push(f.register(nonce).await);
        }
        let (mut stream, task) = f.open(2);
        send(&mut stream, &f.request(5)).await;
        let mut byte = [0];
        assert_eq!(stream.read(&mut byte).await.unwrap(), 0);
        assert_eq!(task.await.unwrap().unwrap_err().to_string(), "signerChannelCapacityReached");
        let (_, server, task) = waiting.pop().unwrap();
        drop(server);
        task.await.unwrap().unwrap();
        f.register(6).await;
    }

    #[tokio::test(start_paused = true)]
    async fn sealed_frames_preserve_previous_failures() {
        let f = Fixture::new(Group::Global);
        let (mut missing, task) = f.open(2);
        send(&mut missing, &json!({"t":"join","channel":"0000"})).await;
        assert_eq!(receive(&mut missing).await["state"], "unavailable");
        task.await.unwrap().unwrap();
        let (channel, mut server, _) = f.register(1).await;
        let (mut desktop, task) = f.open(2);
        send(&mut desktop, &json!({"t":"join","channel":channel})).await;
        assert_eq!(receive(&mut desktop).await["state"], "waiting");
        let frame = json!({"t":"sealed","nonce":"AA==","ciphertext":"AQ=="});
        for stream in [&mut desktop, &mut server] {
            send(stream, &frame).await;
            stream.shutdown().await.unwrap();
        }
        task.await.unwrap().unwrap();
        let source = IpAddr::from([192, 0, 2, 2]);
        assert_eq!(f.gate.0.limits.lock().unwrap().sources[&source].failures, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn source_table_retains_restricted_records_until_expiry() {
        let f = Fixture::new(Group::Global);
        f.gate.0.limits.lock().unwrap().capacity = 1;
        for _ in 0..5 {
            eof(&mut f.join("0000", 1, "unavailable").await).await;
        }
        let (mut client, task) = f.open(2);
        send(&mut client, &json!({"t":"join","channel":"0000"})).await;
        assert_eq!(receive(&mut client).await["state"], "unavailable");
        assert_eq!(task.await.unwrap().unwrap_err().to_string(), "pairSourceTableFull");
        assert!(f.gate.0.limits.lock().unwrap().sources.contains_key(&[192,0,2,1].into()));
        tokio::time::advance(Duration::from_secs(7200)).await;
        let (channel, _server, _) = f.register(1).await;
        f.join(&channel, 2, "waiting").await;
        assert_eq!(f.gate.0.limits.lock().unwrap().sources.len(), 1);
    }

    #[test]
    fn source_table_reclaims_earliest_expiry_and_keeps_active_joins() {
        let mut limits = Limits::new(3);
        let [running, restricted, recent, newcomer] = [1, 2, 3, 4].map(|ip| [192, 0, 2, ip].into());
        assert!(limits.admit(running, NOW).unwrap());
        assert!(limits.admit(restricted, NOW).unwrap());
        limits.finish(restricted, NOW, true);
        assert!(limits.admit(recent, NOW + 10).unwrap());
        limits.finish(recent, NOW + 10, false);
        assert!(limits.admit(newcomer, NOW + 69).is_err());
        assert!(limits.admit(newcomer, NOW + 70).unwrap());
        assert!(!limits.sources.contains_key(&recent));
        assert_eq!(limits.sources[&restricted].failures, 1);
        assert_eq!(limits.sources[&running].active, 1);
        assert!(limits.admit(restricted, NOW + 7200).unwrap());
        assert_eq!(limits.sources[&restricted].failures, 0);
    }

    #[test]
    fn neutral_exchanges_do_not_extend_failure_cooldown() {
        let source = [192, 0, 2, 1].into();
        let mut limits = Limits::new(1);
        assert!(limits.admit(source, NOW).unwrap());
        limits.finish(source, NOW, true);
        assert!(limits.admit(source, NOW + 7199).unwrap());
        limits.finish(source, NOW + 7199, false);
        assert_eq!(limits.sources[&source].failures, 1);
        assert!(limits.admit(source, NOW + 7200).unwrap());
        assert_eq!(limits.sources[&source].failures, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn other_source_completes_client_hello_registration_and_join() {
        let f = Fixture::new(Group::Global);
        let admission = crate::admission::Admission::new(4, 2);
        let limits = Arc::new(crate::PublicLimits::new(4));
        let busy = IpAddr::from([192, 0, 2, 1]);
        let other = IpAddr::from([192, 0, 2, 2]);
        let _first = admission.accept(duplex(16).0, busy).unwrap();
        let _second = admission.accept(duplex(16).0, busy).unwrap();
        assert!(admission.accept(duplex(16).0, busy).is_err());

        let (acceptor, connector) = crate::forward::tests::tls();
        let connect = async || {
            let (client, socket) = duplex(65536);
            let socket = admission.accept(socket, other).unwrap();
            let gate = f.gate.clone();
            let limits = limits.clone();
            let acceptor = acceptor.clone();
            let task = tokio::spawn(async move {
                let (label, stream, permit) = limits.classify(socket, "forward.test").await?;
                assert_eq!(label, "pair");
                let stream = acceptor.accept(stream).await?;
                drop(permit);
                gate.serve(stream, other).await
            });
            let stream = connector.connect("pair.forward.test".try_into().unwrap(), client).await.unwrap();
            (stream, task)
        };
        let (mut server, registration) = connect().await;
        send(&mut server, &f.request(1)).await;
        let registered = receive(&mut server).await;
        assert_eq!(registered["t"], "registered");
        let (mut client, _joining) = connect().await;
        send(&mut client, &json!({"t":"join","channel":registered["channel"]})).await;
        assert_eq!(receive(&mut client).await["state"], "waiting");
        registration.await.unwrap().unwrap();
        assert!(admission.accept((), other).is_err());
        let frame = json!({"t":"confirm","confirmation":"AQ=="});
        send(&mut server, &frame).await;
        assert_eq!(receive(&mut client).await, frame);
    }

    #[tokio::test(start_paused = true)]
    async fn signed_channel_relays_original_frames_in_both_directions_once() {
        let f = Fixture::new(Group::Cn);
        let (channel, mut server, _) = f.register(1).await;
        let mut desktop = f.join(&channel, 2, "waiting").await;
        eof(&mut f.join(&channel, 3, "unavailable").await).await;
        let first = br#"{ "t":"spake2", "message":"Zh==" }"#;
        desktop.write_u32(first.len() as u32).await.unwrap();
        desktop.write_all(first).await.unwrap();
        assert_eq!(bytes(&mut server).await, first);
        let sealed = json!({"t":"sealed","nonce":"AA==","ciphertext":"AP8="});
        send(&mut server, &sealed).await;
        assert_eq!(receive(&mut desktop).await, sealed);
        drop(server);
        eof(&mut desktop).await;
        eof(&mut f.join(&channel, 4, "unavailable").await).await;
    }

    #[tokio::test(start_paused = true)]
    async fn response_after_client_half_close_is_delivered_before_eof() {
        let f = Fixture::new(Group::Global);
        let (channel, mut server, _) = f.register(1).await;
        let mut desktop = f.join(&channel, 2, "waiting").await;
        let request = json!({"t":"sealed","nonce":"AA==","ciphertext":"AQ=="});
        send(&mut desktop, &request).await;
        desktop.shutdown().await.unwrap();
        assert_eq!(receive(&mut server).await, request);
        eof(&mut server).await;
        let response = json!({"t":"sealed","nonce":"AQ==","ciphertext":"Ag=="});
        send(&mut server, &response).await;
        server.shutdown().await.unwrap();
        assert_eq!(receive(&mut desktop).await, response);
        eof(&mut desktop).await;
    }

    #[tokio::test(start_paused = true)]
    async fn simultaneous_joins_admit_exactly_one_peer() {
        let f = Fixture::new(Group::Cn);
        let (channel, _server, _) = f.register(1).await;
        let (mut first, _) = f.open(2);
        let (mut second, _) = f.open(3);
        let join = json!({"t":"join","channel":channel});
        tokio::join!(send(&mut first, &join), send(&mut second, &join));
        let (first, second) = tokio::join!(receive(&mut first), receive(&mut second));
        let mut states = [first["state"].as_str().unwrap(), second["state"].as_str().unwrap()];
        states.sort();
        assert_eq!(states, ["unavailable", "waiting"]);
    }

    #[tokio::test(start_paused = true)]
    async fn full_registration_capacity_still_admits_a_join() {
        let f = Fixture::new(Group::SelfHosted);
        let _reserved = f.gate.0.registrations.try_acquire_many(1023).unwrap();
        let (channel, mut server, registered) = f.register(1).await;
        let (mut excess, task) = f.open(1);
        send(&mut excess, &f.request(2)).await;
        eof(&mut excess).await;
        assert!(task.await.unwrap().is_err());

        let mut desktop = f.join(&channel, 2, "waiting").await;
        registered.await.unwrap().unwrap();
        let (_, _next_server, _) = f.register(2).await;
        let confirm = json!({"t":"confirm","confirmation":"AA=="});
        send(&mut desktop, &confirm).await;
        assert_eq!(receive(&mut server).await, confirm);
    }

    #[tokio::test(start_paused = true)]
    async fn full_join_capacity_preserves_the_waiting_channel() {
        let f = Fixture::new(Group::Global);
        let _reserved = f.gate.0.joins.try_acquire_many(1023).unwrap();
        let (first, server, _) = f.register(1).await;
        let mut desktop = f.join(&first, 2, "waiting").await;
        let (second, _server, _) = f.register(2).await;
        eof(&mut f.join(&second, 3, "unavailable").await).await;
        desktop.shutdown().await.unwrap();
        drop(server);
        eof(&mut desktop).await;
        f.join(&second, 3, "waiting").await;
    }

    #[tokio::test(start_paused = true)]
    async fn expiry_and_offline_have_distinct_wire_results() {
        let f = Fixture::new(Group::Global);
        let (offline, server, task) = f.register(1).await;
        drop(server);
        task.await.unwrap().unwrap();
        eof(&mut f.join(&offline, 2, "offline").await).await;
        let (expired, mut server, _) = f.register(2).await;
        tokio::time::advance(Duration::from_secs(600)).await;
        eof(&mut server).await;
        for channel in [&expired[..], &offline[..], "0000"] {
            eof(&mut f.join(channel, 2, "unavailable").await).await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn disconnect_during_handoff_leaves_the_channel_offline_until_expiry() {
        let f = Fixture::new(Group::SelfHosted);
        let now = (f.clock)();
        let (slot, requested) = oneshot::channel();
        let channel = f.gate.allocate_from(0, now, f.key.public(), slot).unwrap();
        let registration = Registration { gate: f.gate.clone(), channel: channel.clone(), registered_at: now };

        let (mut desktop, task) = f.open(1);
        send(&mut desktop, &json!({"t":"join","channel":channel})).await;
        let response = requested.await.unwrap();
        eof(&mut f.join(&channel, 2, "unavailable").await).await;
        drop(registration);
        drop(response);
        assert_eq!(receive(&mut desktop).await, json!({"t":"status","state":"offline"}));
        eof(&mut desktop).await;
        task.await.unwrap().unwrap();
        eof(&mut f.join(&channel, 3, "offline").await).await;
        assert_eq!(History::read(&f.gate.path(&channel)).unwrap().unwrap().used_at, None);
        tokio::time::advance(Duration::from_secs(600)).await;
        eof(&mut f.join(&channel, 3, "unavailable").await).await;
    }

    #[tokio::test(start_paused = true)]
    async fn invalid_or_replayed_registration_never_receives_a_channel() {
        let f = Fixture::new(Group::SelfHosted);
        let mut invalid = f.request(1);
        invalid["request"]["signature"] = json!("invalid");
        let (mut stream, task) = f.open(1);
        send(&mut stream, &invalid).await;
        eof(&mut stream).await;
        assert!(task.await.unwrap().is_err());
        let (_, server, task) = f.register(1).await;
        drop(server);
        task.await.unwrap().unwrap();
        let (mut stream, task) = f.open(1);
        send(&mut stream, &f.request(1)).await;
        eof(&mut stream).await;
        assert!(task.await.unwrap().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_owner_can_revoke_a_channel_and_replays_are_rejected() {
        let f = Fixture::new(Group::Cn);
        let (channel, mut server, registered) = f.register(1).await;
        let other_key = SecretKey::from_bytes(&[8; 32]);
        let (mut other, task) = f.open(2);
        send(&mut other, &f.revocation(&other_key, &channel, 2)).await;
        eof(&mut other).await;
        assert!(task.await.unwrap().is_err());
        assert!(!registered.is_finished());
        assert_eq!(History::read(&f.gate.path(&channel)).unwrap().unwrap().used_at, None);
        for nonce in [2, 3] {
            let (mut owner, task) = f.open(1);
            send(&mut owner, &f.revocation(&f.key, &channel, nonce)).await;
            assert_eq!(receive(&mut owner).await, json!({"t":"revoked"}));
            eof(&mut owner).await;
            task.await.unwrap().unwrap();
        }
        eof(&mut server).await;
        registered.await.unwrap().unwrap();
        let (mut replay, task) = f.open(1);
        send(&mut replay, &f.revocation(&f.key, &channel, 3)).await;
        eof(&mut replay).await;
        assert!(task.await.unwrap().is_err());
        eof(&mut f.join(&channel, 3, "unavailable").await).await;
        assert!(!f.gate.0.waiting.lock().unwrap().contains_key(&channel));
        assert_eq!(History::read(&f.gate.path(&channel)).unwrap().unwrap().used_at, Some(NOW));
    }

    #[tokio::test(start_paused = true)]
    async fn owner_revocation_closes_both_active_streams_before_acknowledgement() {
        let f = Fixture::new(Group::Cn);
        let (channel, mut server, _) = f.register(1).await;
        let mut desktop = f.join(&channel, 2, "waiting").await;
        let frame = json!({"t":"spake2","message":"AQID"});
        send(&mut desktop, &frame).await;
        assert_eq!(receive(&mut server).await, frame);

        let (mut owner, revoked) = f.open(1);
        send(&mut owner, &f.revocation(&f.key, &channel, 2)).await;
        assert_eq!(receive(&mut owner).await, json!({"t":"revoked"}));
        assert!(desktop.write_all(&[1]).await.is_err());
        assert!(server.write_all(&[1]).await.is_err());
        eof(&mut desktop).await;
        eof(&mut server).await;
        revoked.await.unwrap().unwrap();
        eof(&mut f.join(&channel, 3, "unavailable").await).await;
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_revocations_do_not_wait_for_a_peer_to_read() {
        let f = Fixture::new(Group::Global);
        let (mut server, socket) = duplex(128);
        let gate = f.gate.clone();
        tokio::spawn(async move { gate.serve(socket, [192, 0, 2, 1].into()).await });
        send(&mut server, &f.request(1)).await;
        let channel = receive(&mut server).await["channel"].as_str().unwrap().to_owned();
        let mut desktop = f.join(&channel, 2, "waiting").await;
        send(&mut desktop, &json!({"t":"spake2","message":"AAAA".repeat(2048)})).await;
        assert!(server.read_u32().await.unwrap() > 128);

        let (mut first, _) = f.open(1);
        let (mut second, _) = f.open(1);
        let request = f.revocation(&f.key, &channel, 2);
        let duplicate = f.revocation(&f.key, &channel, 3);
        tokio::join!(send(&mut first, &request), send(&mut second, &duplicate));
        let (first_ack, second_ack) = tokio::join!(receive(&mut first), receive(&mut second));
        assert_eq!(first_ack, json!({"t":"revoked"}));
        assert_eq!(second_ack, first_ack);
        assert_eq!((f.clock)(), NOW);
        assert!(desktop.write_all(&[1]).await.is_err());
        assert!(server.write_all(&[1]).await.is_err());
        eof(&mut desktop).await;
    }

    #[tokio::test(start_paused = true)]
    async fn revocation_before_exchange_starts_sends_a_complete_unavailable_status() {
        let (mut desktop, client) = duplex(32);
        let (mut server, peer) = duplex(32);
        let (cancel, mut revoked) = watch::channel(false);
        cancel.send(true).unwrap();
        let relay = tokio::spawn(async move {
            exchange(Box::new(client), Box::new(peer), Duration::from_secs(600), &mut revoked).await
        });
        assert_eq!(receive(&mut desktop).await, json!({"t":"status","state":"unavailable"}));
        assert!(!relay.await.unwrap().unwrap());
        eof(&mut desktop).await;
        eof(&mut server).await;
    }

    #[tokio::test(start_paused = true)]
    async fn revocation_during_handoff_keeps_both_success_and_disconnect_unavailable() {
        let f = Fixture::new(Group::Cn);
        for return_stream in [false, true] {
            let (slot, requested) = oneshot::channel();
            let now = (f.clock)();
            let channel = f.gate.allocate_from(0, now, f.key.public(), slot).unwrap();
            let registration = Registration {
                gate: f.gate.clone(), channel: channel.clone(), registered_at: now,
            };
            let (mut desktop, join) = f.open(2);
            send(&mut desktop, &json!({"t":"join","channel":channel})).await;
            let response = requested.await.unwrap();
            let (mut owner, revoke) = f.open(1);
            send(&mut owner, &f.revocation(&f.key, &channel, u8::from(return_stream))).await;
            assert_eq!(receive(&mut owner).await, json!({"t":"revoked"}));
            revoke.await.unwrap().unwrap();
            if return_stream {
                let (_server, stream) = duplex(128);
                assert!(response.send((Box::new(stream), registration)).is_ok());
            } else {
                drop(registration);
                drop(response);
            }
            assert_eq!(receive(&mut desktop).await, json!({"t":"status","state":"unavailable"}));
            join.await.unwrap().unwrap();
            eof(&mut f.join(&channel, 3, "unavailable").await).await;
        }
    }

    #[test]
    fn channel_numbers_cover_the_configured_range_and_only_that_range() {
        for (group, first, last) in [
            (Group::Cn, "0000", "FZZZ"),
            (Group::Global, "G000", "ZZZZ"),
            (Group::SelfHosted, "0000", "ZZZZ"),
        ] {
            assert_eq!(group.channel(0), first);
            assert_eq!(group.channel(group.count() - 1), last);
            for prefix in (0..group.count()).step_by(32768) {
                let number = group.channel(prefix);
                assert!(valid_channel(&number));
                assert!((first..=last).contains(&number.as_str()));
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cooldown_survives_restart_and_lasts_a_day_after_last_use() {
        let Fixture { dir, registry, clock, gate, key } = Fixture::new(Group::Cn);
        let now = clock();
        let (send_peer, _recv_peer) = oneshot::channel();
        let code = gate.allocate_from(0, now, key.public(), send_peer).unwrap();
        assert_eq!(code, "0000");
        tokio::time::advance(Duration::from_secs(300)).await;
        assert!(matches!(gate.claim(&code, clock()).unwrap(), Claim::Online { .. }));
        assert!(Registration { gate: gate.clone(), channel: code.clone(), registered_at: now }
            .activate().unwrap().is_some());
        drop(gate);
        let reopened = PairService::with_clock(Group::Cn, dir.path(), registry, clock.clone())
            .unwrap();
        assert!(matches!(reopened.claim(&code, clock()).unwrap(), Claim::Unavailable));
        tokio::time::advance(Duration::from_secs(86399)).await;
        let (peer, _) = oneshot::channel();
        assert_eq!(reopened.allocate_from(0, clock(), key.public(), peer).unwrap(), "0001");
        tokio::time::advance(Duration::from_secs(1)).await;
        let (peer, _) = oneshot::channel();
        assert_eq!(reopened.allocate_from(0, clock(), key.public(), peer).unwrap(), "0000");
    }

    #[tokio::test(start_paused = true)]
    async fn sixth_join_is_rejected_without_consuming_the_channel() {
        let f = Fixture::new(Group::Global);
        let (channel, _server, _) = f.register(1).await;
        for _ in 0..5 {
            eof(&mut f.join("0000", 1, "unavailable").await).await;
        }
        eof(&mut f.join(&channel, 1, "unavailable").await).await;
        f.join(&channel, 2, "waiting").await;
    }

    #[test]
    fn repeated_failures_double_cooldown_to_one_hour() {
        let mut limit = SourceLimit::default();
        for _ in 0..5 {
            assert!(limit.admit(NOW));
            limit.failed(NOW);
        }
        let mut now = NOW;
        for delay in [60, 120, 240, 480, 960, 1920, 3600, 3600] {
            assert!(!limit.admit(now + delay - 1));
            now += delay;
            assert!(limit.admit(now));
            limit.failed(now);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn incomplete_exchanges_count_as_failed_joins() {
        let f = Fixture::new(Group::Global);
        for nonce in 1..=6 {
            let (code, server, _) = f.register(nonce).await;
            let (mut desktop, task) = f.open(2);
            send(&mut desktop, &json!({"t":"join","channel":code})).await;
            assert_eq!(receive(&mut desktop).await["state"], "waiting");
            drop(server);
            drop(desktop);
            task.await.unwrap().unwrap();
            if nonce == 5 {
                tokio::time::advance(Duration::from_secs(60)).await;
            }
        }
        tokio::time::advance(Duration::from_secs(119)).await;
        let (code, _server, _) = f.register(7).await;
        eof(&mut f.join(&code, 2, "unavailable").await).await;
        tokio::time::advance(Duration::from_secs(1)).await;
        f.join(&code, 2, "waiting").await;
    }

    #[tokio::test(start_paused = true)]
    async fn oversized_or_non_pair_frame_closes_both_streams() {
        for invalid in [None, Some(json!({"t":"join","channel":"0000"}))] {
            let f = Fixture::new(Group::Global);
            let (code, mut server, _) = f.register(1).await;
            let mut desktop = f.join(&code, 2, "waiting").await;
            if let Some(invalid) = invalid {
                send(&mut desktop, &invalid).await;
            } else {
                desktop.write_u32(16385).await.unwrap();
            }
            eof(&mut server).await;
            eof(&mut desktop).await;
        }
    }
}
