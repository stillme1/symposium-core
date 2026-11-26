"""Minimal CBOR (RFC 8949) codec: enough for Nitro attestation documents and COSE_Sign1."""
import struct


def _head(major, n):
    if n < 24:
        return bytes([major << 5 | n])
    for ai, fmt in ((24, ">B"), (25, ">H"), (26, ">I"), (27, ">Q")):
        if n < 1 << (8 * struct.calcsize(fmt)):
            return bytes([major << 5 | ai]) + struct.pack(fmt, n)
    raise ValueError("integer too large")


def dumps(v):
    if v is None:
        return b"\xf6"
    if v is True:
        return b"\xf5"
    if v is False:
        return b"\xf4"
    if isinstance(v, int):
        return _head(0, v) if v >= 0 else _head(1, -1 - v)
    if isinstance(v, (bytes, bytearray)):
        return _head(2, len(v)) + bytes(v)
    if isinstance(v, str):
        b = v.encode()
        return _head(3, len(b)) + b
    if isinstance(v, (list, tuple)):
        return _head(4, len(v)) + b"".join(dumps(x) for x in v)
    if isinstance(v, dict):
        return _head(5, len(v)) + b"".join(dumps(k) + dumps(x) for k, x in v.items())
    raise TypeError(f"can't encode {type(v)}")


def loads(data):
    v, i = _load(memoryview(bytes(data)), 0)
    if i != len(data):
        raise ValueError("trailing bytes")
    return v


def _load(b, i):
    ib = b[i]
    major, ai = ib >> 5, ib & 31
    i += 1
    if ai < 24:
        n = ai
    elif ai in (24, 25, 26, 27):
        size = 1 << (ai - 24)
        n = int.from_bytes(b[i:i + size], "big")
        if major == 7 and ai in (25, 26, 27):
            raw = bytes(b[i:i + size])
            i += size
            return (struct.unpack(">e", raw) if ai == 25 else struct.unpack(">f" if ai == 26 else ">d", raw))[0], i
        i += size
    elif ai == 31 and major in (2, 3, 4, 5):     # indefinite length (the AWS Nitro document uses it)
        out = [] if major in (2, 3, 4) else {}
        while b[i] != 0xFF:
            k, i = _load(b, i)
            if major == 5:
                v, i = _load(b, i)
                out[k] = v
            else:
                out.append(k)
        i += 1
        if major == 2:
            return b"".join(out), i
        if major == 3:
            return "".join(out), i
        return out, i
    else:
        raise ValueError("unsupported CBOR")
    if major == 0:
        return n, i
    if major == 1:
        return -1 - n, i
    if major == 2:
        return bytes(b[i:i + n]), i + n
    if major == 3:
        return bytes(b[i:i + n]).decode(), i + n
    if major == 4:
        out = []
        for _ in range(n):
            x, i = _load(b, i)
            out.append(x)
        return out, i
    if major == 5:
        out = {}
        for _ in range(n):
            k, i = _load(b, i)
            out[k], i = _load(b, i)
        return out, i
    if major == 6:
        return _load(b, i)          # tags (e.g. COSE tag 18) are ignored
    if major == 7:
        return {20: False, 21: True, 22: None, 23: None}.get(n), i
    raise ValueError("bad CBOR")
