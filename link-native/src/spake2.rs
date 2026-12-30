use std::{sync::Mutex, time::Duration};

use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce, aead::Aead};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
use rand_core::{CryptoRng, OsRng, RngCore};
use sha2::Sha256;
use spake2::{Ed25519Group, Identity, Password, Spake2};
use tokio::time::Instant;
use zeroize::Zeroizing;

use crate::error;

struct Exchange {
    pake: Spake2<Ed25519Group>,
    message: Vec<u8>,
    side: u8,
    deadline: Instant,
}

impl Exchange {
    fn start(side: u8, password: &[u8], id_a: &[u8], id_b: &[u8], rng: impl CryptoRng + RngCore) -> Self {
        let deadline = Instant::now() + Duration::from_secs(600);
        let (password, a, b) = (Password::new(password), Identity::new(id_a), Identity::new(id_b));
        let (pake, message) = match side {
            b'A' => Spake2::start_a_with_rng(&password, &a, &b, rng),
            b'B' => Spake2::start_b_with_rng(&password, &a, &b, rng),
            _ => unreachable!(),
        };
        Self { pake, message, side, deadline }
    }

    fn finish(self, peer: &[u8]) -> napi::Result<PairKeys> {
        if Instant::now() >= self.deadline {
            return Err(error("PairHandshakeExpired"));
        }
        let shared = Zeroizing::new(self.pake.finish(peer).map_err(|_| error("PairHandshakeError"))?);
        let (a, b) = if self.side == b'A' { (&self.message[..], peer) } else { (peer, &self.message[..]) };
        Ok(derive(&shared, self.side, a, b))
    }
}

#[napi]
pub struct Spake2State(Mutex<Option<Exchange>>);

#[napi(object, object_from_js = false)]
pub struct PairStart {
    pub state: Spake2State,
    pub message: Uint8Array,
}

#[napi(object, object_from_js = false)]
pub struct PairKeys {
    pub seal_key: Uint8Array,
    pub confirmation: Uint8Array,
    pub expected_peer_confirmation: Uint8Array,
}

#[napi(js_name = "spake2Start")]
pub fn spake2_start(side: String, password: Uint8Array, id_a: Uint8Array, id_b: Uint8Array) -> napi::Result<PairStart> {
    let channel = id_a.strip_prefix(b"abu-pair/1 client ").ok_or_else(|| error("Invalid client identity"))?;
    if channel.len() != 4 || !channel.iter().all(|c| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(c))
        || id_b.strip_prefix(b"abu-pair/1 server ") != Some(channel)
    {
        return Err(error("Invalid pairing channel identity"));
    }
    let side = match side.as_str() {
        "A" => b'A',
        "B" => b'B',
        _ => return Err(error("Expected SPAKE2 role A or B")),
    };
    let exchange = Exchange::start(side, &password, &id_a, &id_b, OsRng);
    Ok(PairStart { message: exchange.message.clone().into(), state: Spake2State(Mutex::new(Some(exchange))) })
}

#[napi(js_name = "spake2Finish")]
pub fn spake2_finish(state: &Spake2State, peer_message: Uint8Array) -> napi::Result<PairKeys> {
    state.0.lock().map_err(|_| error("PairHandshakeError"))?.take()
        .ok_or_else(|| error("PairHandshakeConsumed"))?.finish(&peer_message)
}

fn derive(shared: &[u8], side: u8, a: &[u8], b: &[u8]) -> PairKeys {
    let hkdf = Hkdf::<Sha256>::new(None, shared);
    let mut confirm_key = Zeroizing::new([0; 32]);
    let mut seal_keys = vec![0; 64];
    hkdf.expand(b"abu-pair/1 confirmation", &mut *confirm_key).expect("32-byte HKDF output");
    hkdf.expand(b"abu-pair/1 toServer", &mut seal_keys[..32]).expect("32-byte HKDF output");
    hkdf.expand(b"abu-pair/1 toClient", &mut seal_keys[32..]).expect("32-byte HKDF output");
    let confirmation = |role: u8| {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(confirm_key.as_ref()).expect("valid HMAC key");
        mac.update(&[role]);
        mac.update(a);
        mac.update(b);
        mac.finalize().into_bytes().to_vec().into()
    };
    PairKeys { seal_key: seal_keys.into(), confirmation: confirmation(side),
        expected_peer_confirmation: confirmation(if side == b'A' { b'B' } else { b'A' }) }
}

#[napi(object, object_from_js = false)]
pub struct SealedMessage {
    pub nonce: Uint8Array,
    pub ciphertext: Uint8Array,
}

fn cipher(keys: &[u8], direction: &str) -> napi::Result<ChaCha20Poly1305> {
    if keys.len() != 64 {
        return Err(error("PairSealError"));
    }
    let key = match direction {
        "toServer" => &keys[..32],
        "toClient" => &keys[32..],
        _ => return Err(error("PairSealError")),
    };
    ChaCha20Poly1305::new_from_slice(key).map_err(|_| error("PairSealError"))
}

// A random starting point per process and a checked counter prevent local reuse.
fn next_nonce() -> napi::Result<[u8; 12]> {
    static SEQUENCE: std::sync::LazyLock<Mutex<u128>> = std::sync::LazyLock::new(|| {
        let mut seed = [0u8; 16];
        OsRng.fill_bytes(&mut seed[4..]);
        Mutex::new(u128::from_be_bytes(seed))
    });
    let mut next = SEQUENCE.lock().map_err(|_| error("PairSealError"))?;
    if *next >= 1 << 96 {
        return Err(error("PairSealError"));
    }
    let nonce = next.to_be_bytes()[4..].try_into().expect("96-bit nonce");
    *next += 1;
    Ok(nonce)
}

#[napi]
pub fn seal_pair_message(seal_key: Uint8Array, direction: String, plaintext: Uint8Array) -> napi::Result<SealedMessage> {
    let cipher = cipher(&seal_key, &direction)?;
    let nonce = next_nonce()?;
    let ciphertext = cipher.encrypt(Nonce::from_slice(&nonce), plaintext.as_ref()).map_err(|_| error("PairSealError"))?;
    Ok(SealedMessage { nonce: nonce.to_vec().into(), ciphertext: ciphertext.into() })
}

#[napi]
pub fn open_pair_message(seal_key: Uint8Array, direction: String, nonce: Uint8Array, ciphertext: Uint8Array) -> napi::Result<Uint8Array> {
    let nonce: &[u8; 12] = nonce.as_ref().try_into().map_err(|_| error("PairSealError"))?;
    cipher(&seal_key, &direction)?.decrypt(nonce.into(), ciphertext.as_ref())
        .map(Into::into).map_err(|_| error("PairSealError"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::{CryptoRng, RngCore};

    // Dalek reduces 64 little-endian random bytes modulo the group order.
    struct VectorEntropy([u8; 64]);
    impl CryptoRng for VectorEntropy {}
    impl RngCore for VectorEntropy {
        fn fill_bytes(&mut self, dest: &mut [u8]) { dest.copy_from_slice(&self.0); }
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
            self.fill_bytes(dest);
            Ok(())
        }
        fn next_u32(&mut self) -> u32 { unreachable!() }
        fn next_u64(&mut self) -> u64 { unreachable!() }
    }

    fn vector(side: u8) -> Exchange {
        let scalar = match side {
            b'A' => "25184061a70b1142f1a9f043a52cf7033dc308b5a0a32e42b003ecd59c2ac605",
            b'B' => "9fb5e845084e0cbe27ac8b4d3af139b33f3f8a047d4234e2d45d33c5cd367b0f",
            _ => unreachable!(),
        };
        let mut entropy = VectorEntropy([0; 64]);
        hex::decode_to_slice(scalar, &mut entropy.0[..32]).unwrap();
        Exchange::start(side, b"password", b"idA", b"idB", entropy)
    }

    #[tokio::test(start_paused = true)]
    async fn matches_rustcrypto_asymmetric_vector() {
        let a = vector(b'A');
        let b = vector(b'B');
        assert_eq!(hex::encode(&a.message), "416fc960df73c9cf8ed7198b0c9534e2e96a5984bfc5edc023fd24dacf371f2af9");
        assert_eq!(hex::encode(&b.message), "42354e97b88406922b1df4bea1d7870f17aed3dba7c720b313edae315b00959309");
        let expected = hex::decode("712295de7219c675ddd31942184aa26e0a957cf216bc230d165b215047b520c1").unwrap();
        let keys = derive(&expected, b'A', &a.message, &b.message);
        let a_message = a.message.clone();
        let left = a.finish(&b.message).unwrap();
        let right = b.finish(&a_message).unwrap();
        assert_eq!(keys.seal_key.as_ref(), left.seal_key.as_ref());
        assert_eq!(left.expected_peer_confirmation.as_ref(), right.confirmation.as_ref());
        assert_eq!(right.expected_peer_confirmation.as_ref(), left.confirmation.as_ref());
    }

    #[tokio::test(start_paused = true)]
    async fn discards_a_handshake_at_its_deadline() {
        let a = vector(b'A');
        let b = vector(b'B');
        tokio::time::advance(Duration::from_secs(600)).await;
        assert!(a.finish(&b.message).is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn password_and_channel_mismatches_invalidate_both_confirmations() {
        for (password, channel) in [("9QXAP4TC", "K7M2"), ("9QXAP4TB", "K7M3")] {
            let a = Exchange::start(b'A', b"9QXAP4TB", b"abu-pair/1 client K7M2", b"abu-pair/1 server K7M2", VectorEntropy([1; 64]));
            let b = Exchange::start(
                b'B', password.as_bytes(), format!("abu-pair/1 client {channel}").as_bytes(),
                format!("abu-pair/1 server {channel}").as_bytes(), VectorEntropy([2; 64]),
            );
            let first = a.message.clone();
            let left = a.finish(&b.message).unwrap();
            let right = b.finish(&first).unwrap();
            assert_ne!(left.expected_peer_confirmation.as_ref(), right.confirmation.as_ref());
            assert_ne!(right.expected_peer_confirmation.as_ref(), left.confirmation.as_ref());
        }
    }

    #[test]
    fn sealed_registration_authenticates_its_direction_and_all_bytes() {
        let keys = derive(&[42; 32], b'A', b"first", b"second");
        let seal = || seal_pair_message(keys.seal_key.to_vec().into(), "toServer".into(), vec![7; 4].into()).unwrap();
        let packet = seal();
        assert_ne!(packet.nonce.as_ref(), seal().nonce.as_ref());
        let open = |direction: &str, ciphertext: Vec<u8>| open_pair_message(
            keys.seal_key.to_vec().into(), direction.into(), packet.nonce.to_vec().into(), ciphertext.into(),
        );
        assert_eq!(open("toServer", packet.ciphertext.to_vec()).unwrap().as_ref(), &[7; 4]);
        assert!(open("toClient", packet.ciphertext.to_vec()).is_err());
        let mut tampered = packet.ciphertext.to_vec();
        tampered[0] ^= 1;
        assert!(open("toServer", tampered).is_err());
    }
}
