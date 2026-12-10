use atomic_write_file::AtomicWriteFile;
use data_encoding::{BASE32_NOPAD, BASE64URL_NOPAD};
use fs2::FileExt;
use iroh::{EndpointId, Signature};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{BufWriter, ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};
use thiserror::Error;
use tokio::sync::watch;
use tokio_rustls::rustls::pki_types::DnsName;

const SIGNATURE_WINDOW: i64 = 300;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SignedRequest {
    pub message: String,
    pub signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    zone: String,
    public_key: String,
    timestamp: i64,
    nonce: String,
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Action {
    RegisterChannel {},
    RevokeChannel { channel: String },
    RegisterServer {},
    AddDevice { endpoint_id: String },
    RemoveDevice { endpoint_id: String },
    RegisterDomain { host: String, endpoint_id: String, generation: u64 },
    Acme { host: String, generation: u64, value: String, remove: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionKind {
    RegisterChannel,
    RevokeChannel,
    RegisterServer,
    AddDevice,
    RemoveDevice,
    RegisterDomain,
    Acme,
}

impl Action {
    fn kind(&self) -> ActionKind {
        match self {
            Self::RegisterChannel {} => ActionKind::RegisterChannel,
            Self::RevokeChannel { .. } => ActionKind::RevokeChannel,
            Self::RegisterServer {} => ActionKind::RegisterServer,
            Self::AddDevice { .. } => ActionKind::AddDevice,
            Self::RemoveDevice { .. } => ActionKind::RemoveDevice,
            Self::RegisterDomain { .. } => ActionKind::RegisterDomain,
            Self::Acme { .. } => ActionKind::Acme,
        }
    }
}

#[derive(Debug)]
pub enum Applied {
    Ok,
    Channel { owner: EndpointId },
    Revoke { owner: EndpointId, channel: String },
    Domain { gate_endpoint_id: String },
    Dns { name: String, value: String, remove: bool },
}

#[derive(Debug, Error)]
pub enum RegistryError {
    #[error("invalidRequest")]
    Invalid,
    #[error("forbidden")]
    Forbidden,
    #[error("requestAlreadyUsed")]
    Replay,
    #[error("addressMoved")]
    Moved,
    #[error("registryUnavailable")]
    Unavailable,
    #[error("registryStorageError")]
    Storage(#[from] std::io::Error),
    #[error("registryStorageError")]
    StoredData(#[from] serde_json::Error),
}

impl RegistryError {
    pub fn status(&self) -> u16 {
        match self {
            Self::Invalid => 400,
            Self::Forbidden => 403,
            Self::Replay | Self::Moved => 409,
            Self::Unavailable | Self::Storage(_) | Self::StoredData(_) => 500,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Route {
    pub endpoint_id: EndpointId,
    pub generation: u64,
}

#[derive(Clone, Deserialize, Serialize)]
struct Domain {
    owner: EndpointId,
    route: Route,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Records {
    servers: BTreeSet<EndpointId>,
    device_owners: BTreeMap<EndpointId, BTreeSet<EndpointId>>,
    domains: BTreeMap<String, Domain>,
    nonce_expirations: BTreeMap<String, i64>,
    last_timestamp: i64,
}

struct State {
    records: Records,
    routes: BTreeMap<String, watch::Sender<Route>>,
    storage_failed: bool,
}

pub struct Registry {
    zone: String,
    gate: EndpointId,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    path: PathBuf,
    _lock: File,
    state: Mutex<State>,
}

pub fn domain_for(owner: &EndpointId, zone: &str) -> String {
    let label = BASE32_NOPAD.encode(&owner.as_bytes()[..10]).to_ascii_lowercase();
    format!("{label}.{zone}")
}

fn endpoint(text: &str) -> Result<EndpointId, RegistryError> {
    EndpointId::from_z32(text).map_err(|_| RegistryError::Invalid)
}

fn decode_field<const N: usize>(text: &str) -> Result<[u8; N], RegistryError> {
    BASE64URL_NOPAD
        .decode(text.as_bytes())
        .map_err(|_| RegistryError::Invalid)?
        .try_into()
        .map_err(|_| RegistryError::Invalid)
}

impl Registry {
    pub fn open(
        dir: &Path,
        zone: &str,
        gate: EndpointId,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Result<Self, RegistryError> {
        let zone = zone.to_ascii_lowercase();
        DnsName::try_from(format!("_acme-challenge.{}", domain_for(&gate, &zone)))
            .map_err(|_| RegistryError::Invalid)?;
        let valid_character = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.');
        if zone.is_empty() || zone.ends_with('.') || !zone.bytes().all(valid_character) {
            return Err(RegistryError::Invalid);
        }
        fs::create_dir_all(dir)?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("registry.lock"))?;
        FileExt::try_lock_exclusive(&lock)?;
        let path = dir.join("registry.json");
        let records: Records = match File::open(&path) {
            Ok(file) => serde_json::from_reader(std::io::BufReader::new(file))?,
            Err(error) if error.kind() == ErrorKind::NotFound => Records::default(),
            Err(error) => return Err(error.into()),
        };
        let state = State { records, routes: BTreeMap::new(), storage_failed: false };
        Ok(Self { zone, gate, clock, path, _lock: lock, state: Mutex::new(state) })
    }

    fn state(&self) -> Result<MutexGuard<'_, State>, RegistryError> {
        let state = self.state.lock().map_err(|_| RegistryError::Unavailable)?;
        if state.storage_failed {
            return Err(RegistryError::Unavailable);
        }
        Ok(state)
    }

    pub fn allowed(&self, id: &EndpointId) -> Result<bool, RegistryError> {
        let state = self.state()?;
        Ok(*id == self.gate
            || state.records.servers.contains(id)
            || state.records.device_owners.contains_key(id))
    }

    pub fn watch_route(&self, host: &str) -> Result<Option<watch::Receiver<Route>>, RegistryError> {
        let mut state = self.state()?;
        let host = host.to_ascii_lowercase();
        let Some(route) = state.records.domains.get(&host).map(|domain| domain.route) else {
            return Ok(None);
        };
        let sender = state.routes.entry(host).or_insert_with(|| watch::channel(route).0);
        Ok(Some(sender.subscribe()))
    }

    pub fn apply(
        &self,
        request: &SignedRequest,
        expected: ActionKind,
    ) -> Result<Applied, RegistryError> {
        let message: Message = serde_json::from_str(&request.message).map_err(|_| RegistryError::Invalid)?;
        if message.zone != self.zone || message.action.kind() != expected {
            return Err(RegistryError::Forbidden);
        }
        let owner = endpoint(&message.public_key)?;
        decode_field::<16>(&message.nonce)?;
        let signature = Signature::from_bytes(&decode_field(&request.signature)?);
        owner.verify(format!("abu-gate/1\n{}", request.message).as_bytes(), &signature)
            .map_err(|_| RegistryError::Forbidden)?;

        let mut state = self.state()?;
        let now = (self.clock)().max(state.records.last_timestamp);
        if now.abs_diff(message.timestamp) > SIGNATURE_WINDOW as u64 {
            return Err(RegistryError::Forbidden);
        }
        let nonce = format!("{}:{}", owner.to_z32(), message.nonce);
        if state.records.nonce_expirations.get(&nonce).is_some_and(|expiry| *expiry >= now) {
            return Err(RegistryError::Replay);
        }
        let mut next = state.records.clone();
        let result = self.apply_action(&mut next, owner, &message.action)?;
        next.last_timestamp = now;
        next.nonce_expirations.retain(|_, expiry| *expiry >= now);
        next.nonce_expirations.insert(nonce, message.timestamp.saturating_add(SIGNATURE_WINDOW));
        let mut file = AtomicWriteFile::open(&self.path)?;
        {
            let mut buffer = BufWriter::new(&mut file);
            serde_json::to_writer(&mut buffer, &next)?;
            buffer.flush()?;
        }
        // A commit error may follow the rename. Reopen the registry before serving more requests.
        if let Err(error) = file.commit() {
            state.storage_failed = true;
            state.routes.clear();
            return Err(error.into());
        }
        if let Action::RegisterDomain { host, .. } = &message.action
            && let Some(sender) = state.routes.get(host)
        {
            let route = next.domains[host].route;
            sender.send_if_modified(|old| {
                let changed = *old != route;
                *old = route;
                changed
            });
        }
        state.records = next;
        Ok(result)
    }

    fn apply_action(
        &self,
        records: &mut Records,
        owner: EndpointId,
        action: &Action,
    ) -> Result<Applied, RegistryError> {
        match action {
            Action::RegisterChannel {} => return Ok(Applied::Channel { owner }),
            Action::RevokeChannel { channel } => {
                if !crate::pair::valid_channel(channel) {
                    return Err(RegistryError::Invalid);
                }
                return Ok(Applied::Revoke { owner, channel: channel.clone() });
            }
            Action::RegisterServer {} => {
                records.servers.insert(owner);
            }
            Action::AddDevice { endpoint_id } | Action::RemoveDevice { endpoint_id } => {
                if !records.servers.contains(&owner) {
                    return Err(RegistryError::Forbidden);
                }
                let device = endpoint(endpoint_id)?;
                if matches!(action, Action::AddDevice { .. }) {
                    records.device_owners.entry(device).or_default().insert(owner);
                } else if let Some(owners) = records.device_owners.get_mut(&device) {
                    owners.remove(&owner);
                    if owners.is_empty() {
                        records.device_owners.remove(&device);
                    }
                }
            }
            Action::RegisterDomain { host, endpoint_id, generation } => {
                if *generation == 0 {
                    return Err(RegistryError::Invalid);
                }
                if *host != domain_for(&owner, &self.zone) {
                    return Err(RegistryError::Forbidden);
                }
                let route = Route { endpoint_id: endpoint(endpoint_id)?, generation: *generation };
                if let Some(current) = records.domains.get(host) {
                    if current.owner != owner {
                        return Err(RegistryError::Forbidden);
                    }
                    let same_generation = route.generation == current.route.generation;
                    if route.generation < current.route.generation
                        || (same_generation && route.endpoint_id != current.route.endpoint_id)
                    {
                        return Err(RegistryError::Moved);
                    }
                }
                records.domains.insert(host.clone(), Domain { owner, route });
                return Ok(Applied::Domain { gate_endpoint_id: self.gate.to_z32() });
            }
            Action::Acme { host, generation, value, remove } => {
                if *host != domain_for(&owner, &self.zone) {
                    return Err(RegistryError::Forbidden);
                }
                let current = records.domains.get(host).ok_or(RegistryError::Forbidden)?;
                if current.owner != owner {
                    return Err(RegistryError::Forbidden);
                }
                if *generation != current.route.generation {
                    return Err(RegistryError::Moved);
                }
                decode_field::<32>(value)?;
                return Ok(Applied::Dns {
                    name: format!("_acme-challenge.{host}"),
                    value: value.clone(),
                    remove: *remove,
                });
            }
        }
        Ok(Applied::Ok)
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use iroh::SecretKey;
    use serde_json::{Value, json};

    pub fn signed(key: &SecretKey, zone: &str, now: i64, nonce: u8, action: Value) -> SignedRequest {
        let message = json!({
            "zone": zone, "publicKey": key.public().to_z32(), "timestamp": now,
            "nonce": BASE64URL_NOPAD.encode(&[nonce; 16]), "action": action
        }).to_string();
        let signature = key.sign(format!("abu-gate/1\n{message}").as_bytes());
        SignedRequest { message, signature: BASE64URL_NOPAD.encode(&signature.to_bytes()) }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::signed;
    use super::*;
    use iroh::SecretKey;
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicI64, Ordering};

    const ZONE: &str = "gate.example";
    const NOW: i64 = 10_000;

    fn key(byte: u8) -> SecretKey {
        SecretKey::from_bytes(&[byte; 32])
    }

    fn directory() -> tempfile::TempDir {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent");
        std::fs::create_dir_all(&root).unwrap();
        tempfile::tempdir_in(root).unwrap()
    }

    fn open(dir: &Path) -> Registry {
        Registry::open(dir, ZONE, key(99).public(), Arc::new(|| NOW)).unwrap()
    }

    fn request(key: &SecretKey, nonce: u8, action: Value) -> SignedRequest {
        signed(key, ZONE, NOW, nonce, action)
    }

    fn domain(host: &str, endpoint: EndpointId, generation: u64) -> Value {
        json!({"type":"registerDomain","host":host,"endpointId":endpoint.to_z32(),"generation":generation})
    }

    #[test]
    fn signed_channel_checks_action_zone_age_signature_and_persistent_nonce() {
        let dir = directory();
        let now = Arc::new(AtomicI64::new(NOW));
        let clock = now.clone();
        let registry = Registry::open(dir.path(), ZONE, key(99).public(), Arc::new(move || clock.load(Ordering::SeqCst))).unwrap();
        let signer = key(1);
        let action = json!({"type":"registerChannel"});
        let req = request(&signer, 1, action.clone());
        let wrong_signer = request(&key(2), 1, action.clone());
        let forged = SignedRequest { signature: wrong_signer.signature, message: req.message.clone() };
        assert_eq!(registry.apply(&forged, ActionKind::RegisterChannel).unwrap_err().status(), 403);
        assert!(registry.apply(&req, ActionKind::RegisterServer).is_err());
        let other_zone = signed(&signer, "another.example", NOW, 1, action.clone());
        assert!(registry.apply(&other_zone, ActionKind::RegisterChannel).is_err());
        for timestamp in [NOW - 301, NOW + 301, i64::MIN, i64::MAX] {
            let stale = signed(&signer, ZONE, timestamp, 1, action.clone());
            assert!(registry.apply(&stale, ActionKind::RegisterChannel).is_err());
        }
        let future = signed(&signer, ZONE, NOW + 300, 2, action.clone());
        registry.apply(&future, ActionKind::RegisterChannel).unwrap();
        registry.apply(&req, ActionKind::RegisterChannel).unwrap();
        now.store(NOW + 599, Ordering::SeqCst);
        registry.apply(&signed(&signer, ZONE, NOW + 599, 3, action), ActionKind::RegisterChannel).unwrap();
        assert_eq!(registry.apply(&future, ActionKind::RegisterChannel).unwrap_err().status(), 409);
        drop(registry);
        let restarted = open(dir.path());
        assert_eq!(restarted.apply(&future, ActionKind::RegisterChannel).unwrap_err().status(), 409);
    }

    #[test]
    fn relay_grants_are_scoped_to_the_registering_server_and_survive_restarts() {
        let dir = directory();
        let registry = open(dir.path());
        let alice = key(1);
        let bob = key(2);
        let device = key(3).public();
        assert!(!registry.allowed(&device).unwrap());
        assert!(registry.allowed(&key(99).public()).unwrap());
        let add = json!({"type":"addDevice","endpointId":device.to_z32()});
        let remove = json!({"type":"removeDevice","endpointId":device.to_z32()});
        assert!(registry.apply(&request(&alice, 1, add.clone()), ActionKind::AddDevice).is_err());
        for server in [&alice, &bob] {
            registry.apply(&request(server, 2, json!({"type":"registerServer"})), ActionKind::RegisterServer).unwrap();
            assert!(registry.allowed(&server.public()).unwrap());
        }
        registry.apply(&request(&alice, 3, add.clone()), ActionKind::AddDevice).unwrap();
        registry.apply(&request(&bob, 3, add), ActionKind::AddDevice).unwrap();
        registry.apply(&request(&bob, 4, remove.clone()), ActionKind::RemoveDevice).unwrap();
        drop(registry);
        let registry = open(dir.path());
        assert!(registry.allowed(&device).unwrap());
        registry.apply(&request(&alice, 4, remove), ActionKind::RemoveDevice).unwrap();
        assert!(!registry.allowed(&device).unwrap());
    }

    #[test]
    fn channel_revocation_authenticates_its_signer_and_binds_the_action_and_channel() {
        let dir = directory();
        let registry = open(dir.path());
        let signer = key(1);
        let register = request(&signer, 1, json!({"type":"registerChannel"}));
        let revoke = request(&signer, 2, json!({"type":"revokeChannel","channel":"Z0A1"}));
        assert!(registry.apply(&register, ActionKind::RevokeChannel).is_err());
        assert!(registry.apply(&revoke, ActionKind::RegisterChannel).is_err());
        let mut changed = request(&signer, 2, json!({"type":"revokeChannel","channel":"Z0A2"}));
        changed.signature.clone_from(&revoke.signature);
        assert!(matches!(registry.apply(&changed, ActionKind::RevokeChannel), Err(RegistryError::Forbidden)));
        for invalid in ["Z0A", "Z0A01", "Z0I1", "z0a1"] {
            let req = request(&signer, 3, json!({"type":"revokeChannel","channel":invalid}));
            assert!(matches!(registry.apply(&req, ActionKind::RevokeChannel), Err(RegistryError::Invalid)));
        }
        assert!(matches!(registry.apply(&register, ActionKind::RegisterChannel),
            Ok(Applied::Channel { owner }) if owner == signer.public()));
        assert!(matches!(registry.apply(&revoke, ActionKind::RevokeChannel),
            Ok(Applied::Revoke { owner, channel }) if owner == signer.public() && channel == "Z0A1"));
        assert!(matches!(registry.apply(&revoke, ActionKind::RevokeChannel), Err(RegistryError::Replay)));
    }

    #[test]
    fn domain_pins_owner_and_fences_routes_by_generation() {
        let dir = directory();
        let registry = open(dir.path());
        let address = key(1);
        let old = key(2).public();
        let new = key(3).public();
        let host = domain_for(&address.public(), ZONE);
        assert_eq!(host, format!("{}.{}", BASE32_NOPAD.encode(&address.public().as_bytes()[..10]).to_ascii_lowercase(), ZONE));
        assert!(registry.watch_route(&host).unwrap().is_none());
        let attach = |signer: &SecretKey, nonce, endpoint, generation| {
            registry.apply(&request(signer, nonce, domain(&host, endpoint, generation)), ActionKind::RegisterDomain)
        };
        assert!(attach(&address, 1, old, 0).is_err());
        assert!(matches!(attach(&address, 2, old, 1), Ok(Applied::Domain { gate_endpoint_id }) if gate_endpoint_id == key(99).public().to_z32()));
        let mut watched = registry.watch_route(&host).unwrap().unwrap();
        assert_eq!(watched.borrow().endpoint_id, old);
        attach(&address, 3, old, 1).unwrap();
        assert!(!watched.has_changed().unwrap());
        assert!(attach(&key(4), 4, new, 2).is_err());
        assert!(attach(&address, 5, new, 1).is_err());
        attach(&address, 6, new, 2).unwrap();
        assert!(watched.has_changed().unwrap());
        assert_eq!(watched.borrow_and_update().endpoint_id, new);
        assert_eq!(attach(&address, 7, old, 1).unwrap_err().status(), 409);
        drop(registry);
        let registry = open(dir.path());
        assert_eq!(registry.watch_route(&host.to_ascii_uppercase()).unwrap().unwrap().borrow().endpoint_id, new);
        assert!(registry.watch_route(&format!("extra.{host}")).unwrap().is_none());
    }

    #[test]
    fn dns_authorizes_current_owner_generation_and_exact_challenge_value() {
        let dir = directory();
        let registry = open(dir.path());
        let address = key(1);
        let host = domain_for(&address.public(), ZONE);
        registry.apply(&request(&address, 1, domain(&host, key(2).public(), 2)), ActionKind::RegisterDomain).unwrap();
        let value = BASE64URL_NOPAD.encode(&[7; 32]);
        let dns = |signer: &SecretKey, host: &str, generation, value: &str, remove| {
            registry.apply(&request(signer, if remove { 4 } else { 3 }, json!({"type":"acme","host":host,"generation":generation,"value":value,"remove":remove})), ActionKind::Acme)
        };
        assert!(dns(&key(3), &host, 2, &value, false).is_err());
        assert!(dns(&address, &domain_for(&key(3).public(), ZONE), 2, &value, false).is_err());
        assert!(dns(&address, &host, 1, &value, false).is_err());
        assert!(dns(&address, &host, 2, "x\n", false).is_err());
        for remove in [false, true] {
            assert!(matches!(dns(&address, &host, 2, &value, remove),
                Ok(Applied::Dns { name, value: token, remove: flag }) if name == format!("_acme-challenge.{host}") && token == value && flag == remove));
        }
    }

    #[test]
    fn a_pinned_full_key_wins_when_two_addresses_share_the_same_subdomain_label() {
        let dir = directory();
        let claimant = key(8);
        let public = claimant.public();
        let host = domain_for(&public, ZONE);
        let pinned = (0..=u8::MAX)
            .filter(|byte| *byte != public.as_bytes()[31])
            .find_map(|byte| {
                let mut bytes = *public.as_bytes();
                bytes[31] = byte;
                EndpointId::from_bytes(&bytes).ok()
            })
            .unwrap();
        assert_ne!(pinned, public);
        assert_eq!(domain_for(&pinned, ZONE), host);
        let mut records = Records::default();
        let active = Route { endpoint_id: key(9).public(), generation: 1 };
        records.domains.insert(host.clone(), Domain { owner: pinned, route: active });
        fs::write(dir.path().join("registry.json"), serde_json::to_vec(&records).unwrap()).unwrap();
        let registry = open(dir.path());
        let req = request(&claimant, 1, domain(&host, public, 2));
        assert!(matches!(registry.apply(&req, ActionKind::RegisterDomain), Err(RegistryError::Forbidden)));
        let challenge = request(&claimant, 2, json!({"type":"acme","host":host,"generation":1,"value":BASE64URL_NOPAD.encode(&[0;32]),"remove":false}));
        assert!(matches!(registry.apply(&challenge, ActionKind::Acme), Err(RegistryError::Forbidden)));
        assert_eq!(*registry.watch_route(&host).unwrap().unwrap().borrow(), active);
    }

    #[test]
    fn concurrent_updates_keep_the_highest_generation_and_only_one_writer_opens_the_directory() {
        let dir = directory();
        let registry = open(dir.path());
        assert!(Registry::open(dir.path(), ZONE, key(99).public(), Arc::new(|| NOW)).is_err());
        let signer = key(5);
        let host = domain_for(&signer.public(), ZONE);
        let older = request(&signer, 1, domain(&host, key(6).public(), 1));
        let newer = request(&signer, 2, domain(&host, key(7).public(), 2));
        std::thread::scope(|threads| {
            let low = threads.spawn(|| registry.apply(&older, ActionKind::RegisterDomain));
            let high = threads.spawn(|| registry.apply(&newer, ActionKind::RegisterDomain));
            high.join().unwrap().unwrap();
            assert!(matches!(low.join().unwrap(), Ok(Applied::Domain { .. }) | Err(RegistryError::Moved)));
        });
        drop(registry);
        assert_eq!(open(dir.path()).watch_route(&host).unwrap().unwrap().borrow().generation, 2);
    }
}
