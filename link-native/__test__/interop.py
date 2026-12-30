import hashlib
import hmac
import json
import sys

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from spake2 import SPAKE2_A, SPAKE2_B


def main():
    request = json.load(sys.stdin)
    role = request["role"]
    cls = {"A": SPAKE2_A, "B": SPAKE2_B}[role]
    exchange = cls(b"9QXAP4TB", idA=b"abu-pair/1 client K7M2", idB=b"abu-pair/1 server K7M2")
    own = exchange.start()
    peer = bytes.fromhex(request["message"])
    shared = exchange.finish(peer)
    transcript = own + peer if role == "A" else peer + own

    def derive(label):
        return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=b"abu-pair/1 " + label).derive(shared)

    direction = b"toServer" if role == "A" else b"toClient"
    nonce = bytes(12)
    encrypted = ChaCha20Poly1305(derive(direction)).encrypt(nonce, b"pair.register", None)
    key = derive(b"confirmation")
    peer_role = b"B" if role == "A" else b"A"
    json.dump({
        "message": own.hex(),
        "confirmation": hmac.digest(key, role.encode() + transcript, hashlib.sha256).hex(),
        "expected": hmac.digest(key, peer_role + transcript, hashlib.sha256).hex(),
        "nonce": nonce.hex(),
        "ciphertext": encrypted.hex(),
        "direction": direction.decode(),
    }, sys.stdout)


if __name__ == "__main__":
    main()
