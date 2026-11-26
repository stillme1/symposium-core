"""Nitro Enclave attestation: produce documents (inside the enclave) and verify them (anywhere).

A document is a COSE_Sign1 (ES384) over a CBOR map holding the enclave image hash (PCR0),
our public key, and the client's nonce, signed by a certificate chain ending in the AWS
Nitro root. Anyone can verify it against the published root and the published image hash.

Dev mode (MIDWIFE_DEV=1) signs the same format with a throwaway local root, so the whole
verification path can be tested off AWS. A dev document never verifies against the AWS root.
"""
import base64
import ctypes
import datetime
import fcntl
import hashlib
import os

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature
from cryptography.x509.oid import NameOID

from . import cbor

HERE = os.path.dirname(os.path.abspath(__file__))
AWS_ROOT_PEM = os.path.join(HERE, "aws_nitro_root_g1.pem")
# SHA-256 of the AWS Nitro Enclaves Root-G1 certificate (DER), as downloaded from
# https://aws-nitro-enclaves.amazonaws.com/AWS_NitroEnclaves_Root-G1.zip
AWS_ROOT_SHA256 = "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b"
DEV_PCR0 = hashlib.sha384(b"midwife-dev-mode-not-an-enclave").digest()


# ---------------------------------------------------------------- producing (inside the enclave)

class _IoVec(ctypes.Structure):
    _fields_ = [("iov_base", ctypes.c_void_p), ("iov_len", ctypes.c_size_t)]


class _NsmMessage(ctypes.Structure):
    _fields_ = [("request", _IoVec), ("response", _IoVec)]


def _nsm_ioctl_number():
    # _IOWR(0x0A, 0, struct nsm_message), as in the Nitro Secure Module driver
    return (3 << 30) | (ctypes.sizeof(_NsmMessage) << 16) | (0x0A << 8) | 0


def nsm_attestation(public_key=None, nonce=None, user_data=None):
    """Asks the Nitro Secure Module (/dev/nsm) for a signed attestation document."""
    req = cbor.dumps({"Attestation": {"user_data": user_data, "nonce": nonce, "public_key": public_key}})
    req_buf = ctypes.create_string_buffer(req, len(req))
    resp_buf = ctypes.create_string_buffer(0x3000)
    msg = _NsmMessage(_IoVec(ctypes.addressof(req_buf), len(req)),
                      _IoVec(ctypes.addressof(resp_buf), len(resp_buf)))
    fd = os.open("/dev/nsm", os.O_RDWR)
    try:
        fcntl.ioctl(fd, _nsm_ioctl_number(), msg)
    finally:
        os.close(fd)
    resp = cbor.loads(resp_buf.raw[:msg.response.iov_len])
    if "Attestation" not in resp:
        raise RuntimeError(f"NSM error: {resp}")
    return resp["Attestation"]["document"]


class DevAttestor:
    """Same document format, signed by a throwaway local root. For tests and local runs only."""

    def __init__(self):
        now = datetime.datetime.now(datetime.timezone.utc)
        self.root_key = ec.generate_private_key(ec.SECP384R1())
        self.leaf_key = ec.generate_private_key(ec.SECP384R1())
        name = lambda cn: x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])
        self.root = (x509.CertificateBuilder().subject_name(name("midwife dev root")).issuer_name(name("midwife dev root"))
                     .public_key(self.root_key.public_key()).serial_number(1)
                     .not_valid_before(now - datetime.timedelta(minutes=5)).not_valid_after(now + datetime.timedelta(days=2))
                     .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
                     .sign(self.root_key, hashes.SHA384()))
        self.leaf = (x509.CertificateBuilder().subject_name(name("midwife dev enclave")).issuer_name(self.root.subject)
                     .public_key(self.leaf_key.public_key()).serial_number(2)
                     .not_valid_before(now - datetime.timedelta(minutes=5)).not_valid_after(now + datetime.timedelta(days=1))
                     .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
                     .sign(self.root_key, hashes.SHA384()))
        self.root_der = self.root.public_bytes(serialization.Encoding.DER)

    def __call__(self, public_key=None, nonce=None, user_data=None):
        import time
        payload = cbor.dumps({
            "module_id": "midwife-dev", "digest": "SHA384", "timestamp": int(time.time() * 1000),
            "pcrs": {0: DEV_PCR0, 1: bytes(48), 2: bytes(48)},
            "certificate": self.leaf.public_bytes(serialization.Encoding.DER),
            "cabundle": [self.root_der], "public_key": public_key, "user_data": user_data, "nonce": nonce})
        protected = cbor.dumps({1: -35})
        sig_der = self.leaf_key.sign(cbor.dumps(["Signature1", protected, b"", payload]), ec.ECDSA(hashes.SHA384()))
        r, s = decode_dss_signature(sig_der)
        return cbor.dumps([protected, {}, payload, r.to_bytes(48, "big") + s.to_bytes(48, "big")])


# ---------------------------------------------------------------- verifying (CLI tool, tests)

class VerifyError(Exception):
    pass


def verify(doc, expected_pcr0s, nonce=None, root_sha256=AWS_ROOT_SHA256, now=None):
    """Verifies a document. Returns its payload (dict). Raises VerifyError with the reason."""
    try:
        cose = cbor.loads(doc)
        protected, _unprotected, payload_b, sig = cose
        if cbor.loads(protected).get(1) != -35:
            raise VerifyError("not signed with ES384")
        p = cbor.loads(payload_b)
        bundle = [x509.load_der_x509_certificate(c) for c in p["cabundle"]]
        leaf = x509.load_der_x509_certificate(p["certificate"])
    except VerifyError:
        raise
    except Exception as e:
        raise VerifyError(f"malformed document: {e}")
    if hashlib.sha256(p["cabundle"][0]).hexdigest() != root_sha256:
        raise VerifyError("certificate chain does not start at the pinned root")
    now = now or datetime.datetime.now(datetime.timezone.utc)
    chain = bundle + [leaf]
    for i, cert in enumerate(chain):
        if not (cert.not_valid_before_utc <= now <= cert.not_valid_after_utc):
            raise VerifyError(f"certificate {i} is not valid now")
        if i:
            issuer = chain[i - 1]
            try:
                bc = issuer.extensions.get_extension_for_class(x509.BasicConstraints).value
            except x509.ExtensionNotFound:
                bc = None
            if not (bc and bc.ca):
                raise VerifyError(f"certificate {i - 1} is not a CA")
            try:
                cert.verify_directly_issued_by(issuer)
            except Exception:
                raise VerifyError(f"certificate {i} is not signed by certificate {i - 1}")
    if len(sig) != 96:
        raise VerifyError("bad signature length")
    der = encode_dss_signature(int.from_bytes(sig[:48], "big"), int.from_bytes(sig[48:], "big"))
    try:
        leaf.public_key().verify(der, cbor.dumps(["Signature1", protected, b"", payload_b]), ec.ECDSA(hashes.SHA384()))
    except Exception:
        raise VerifyError("document signature is invalid")
    pcr0 = p["pcrs"][0].hex()
    if pcr0 not in [x.lower() for x in expected_pcr0s]:
        raise VerifyError(f"PCR0 {pcr0} is not a published build")
    if nonce is not None and p.get("nonce") != nonce:
        raise VerifyError("nonce mismatch (replayed document?)")
    if not p.get("public_key"):
        raise VerifyError("document carries no public key")
    return p


def b64(b):
    return base64.b64encode(b).decode()
