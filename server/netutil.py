"""Networking inside the enclave, which has no network card: only a vsock to the host.

Outbound calls go to three providers only: Anthropic (the model), Deepgram (tokens for listening to the user's voice)
and Amazon Polly (the replies read aloud, server/tts.py):
python -> 127.0.0.N:443 (this forwarder) -> vsock port -> host's vsock-proxy for that one provider
-> internet. Each provider has its own loopback address and vsock port, all fixed here, in the image.
TLS runs end to end from inside the enclave, verified against the CA bundle in the image, so the
host relays only ciphertext and can't redirect the traffic anywhere else.
"""
import fcntl
import socket
import struct
import threading

PARENT_CID = 3
# provider host -> (loopback address inside the enclave, vsock port of its proxy on the host)
PROVIDERS = {
    "api.anthropic.com": ("127.0.0.1", 8000),
    "api.deepgram.com": ("127.0.0.4", 8003),
    "polly.ap-southeast-2.amazonaws.com": ("127.0.0.5", 8004),
}


def bring_up_loopback():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        flags = struct.unpack("16sh", fcntl.ioctl(s, 0x8913, struct.pack("16sh", b"lo", 0)))[1]   # SIOCGIFFLAGS
        fcntl.ioctl(s, 0x8914, struct.pack("16sh", b"lo", flags | 0x1))                            # SIOCSIFFLAGS, IFF_UP
    finally:
        s.close()


def route_providers_to_loopback():
    with open("/etc/hosts", "a+") as f:
        f.seek(0)
        known = f.read()
        for host, (ip, _) in PROVIDERS.items():
            if host not in known:
                f.write(f"\n{ip} {host}\n")


def _pump(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def start_outbound_forwarders():
    for ip, port in PROVIDERS.values():
        start_outbound_forwarder(ip, port)


def start_outbound_forwarder(ip, vsock_port, listen_port=443):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((ip, listen_port))
    srv.listen(64)

    def accept_loop():
        while True:
            client, _ = srv.accept()
            upstream = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
            try:
                upstream.connect((PARENT_CID, vsock_port))
            except OSError:
                client.close()
                continue
            threading.Thread(target=_pump, args=(client, upstream), daemon=True).start()
            threading.Thread(target=_pump, args=(upstream, client), daemon=True).start()
    threading.Thread(target=accept_loop, daemon=True).start()
