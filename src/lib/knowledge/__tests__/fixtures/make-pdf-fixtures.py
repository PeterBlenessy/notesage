#!/usr/bin/env python3
"""Write the PDF fixtures for pdf-text.real.test.ts, next to this script.

    python3 src/lib/knowledge/__tests__/fixtures/make-pdf-fixtures.py

Hand-built PDFs of about a kilobyte each, standard library only, and the same
bytes on every run:

- two-pages.pdf  two pages of Helvetica text, three and two lines
- no-text.pdf    two pages that only draw rectangles (a "scan": no text layer)
- encrypted.pdf  the first page above, encrypted with the user password
                 "sesame" (standard security handler, RC4 40-bit)

not-a-pdf.pdf is a text file and is not written here.
"""
import hashlib, os, sys

def build(pages, encrypt=None):
    """pages: list of content-stream strings. encrypt: None or user password (bytes)."""
    objs = {}
    n_pages = len(pages)
    # 1 catalog, 2 pages, 3 font, then per page: page obj, content obj
    kids = []
    next_id = 4
    page_ids = []
    for content in pages:
        page_ids.append((next_id, next_id + 1, content))
        kids.append(f"{next_id} 0 R")
        next_id += 2
    objs[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objs[2] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {n_pages} >>".encode()
    objs[3] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
    streams = {}
    for pid, cid, content in page_ids:
        objs[pid] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] "
                     f"/Resources << /Font << /F1 3 0 R >> >> /Contents {cid} 0 R >>").encode()
        streams[cid] = content.encode("latin-1")

    trailer_extra = b""
    file_id = hashlib.md5(b"notesage-fixture").digest()
    if encrypt is not None:
        PAD = bytes.fromhex("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A")
        def rc4(key, data):
            S = list(range(256)); j = 0
            for i in range(256):
                j = (j + S[i] + key[i % len(key)]) % 256; S[i], S[j] = S[j], S[i]
            out = bytearray(); i = j = 0
            for b in data:
                i = (i + 1) % 256; j = (j + S[i]) % 256; S[i], S[j] = S[j], S[i]
                out.append(b ^ S[(S[i] + S[j]) % 256])
            return bytes(out)
        user = (encrypt + PAD)[:32]
        owner = user  # owner password = user password
        # Algorithm 3 (R2): O entry
        okey = hashlib.md5(owner).digest()[:5]
        O = rc4(okey, user)
        P = -4  # all permissions
        pbytes = (P & 0xFFFFFFFF).to_bytes(4, "little")
        # Algorithm 2: file key
        key = hashlib.md5(user + O + pbytes + file_id).digest()[:5]
        # Algorithm 4 (R2): U entry
        U = rc4(key, PAD)
        enc_id = next_id; next_id += 1
        def hexs(b): return b"<" + b.hex().encode() + b">"
        objs[enc_id] = b"<< /Filter /Standard /V 1 /R 2 /Length 40 /O " + hexs(O) + b" /U " + hexs(U) + f" /P {P} >>".encode()
        trailer_extra = f" /Encrypt {enc_id} 0 R".encode()
        def objkey(num): return hashlib.md5(key + num.to_bytes(3, "little") + (0).to_bytes(2, "little")).digest()[:10]
        for cid in list(streams):
            streams[cid] = rc4(objkey(cid), streams[cid])

    for cid, data in streams.items():
        objs[cid] = b"<< /Length " + str(len(data)).encode() + b" >>\nstream\n" + data + b"\nendstream"

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for num in sorted(objs):
        offsets[num] = len(out)
        out += f"{num} 0 obj\n".encode() + objs[num] + b"\nendobj\n"
    xref = len(out)
    size = max(objs) + 1
    out += f"xref\n0 {size}\n".encode()
    out += b"0000000000 65535 f \n"
    for num in range(1, size):
        out += f"{offsets[num]:010d} 00000 n \n".encode()
    idhex = file_id.hex()
    out += (f"trailer\n<< /Size {size} /Root 1 0 R /ID [<{idhex}> <{idhex}>]").encode() + trailer_extra + b" >>\n"
    out += f"startxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)

def text(lines, size=12, x=20, y=170, leading=16):
    ops = [f"BT /F1 {size} Tf {leading} TL {x} {y} Td"]
    for i, line in enumerate(lines):
        esc = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        ops.append(f"({esc}) Tj T*")
    ops.append("ET")
    return "\n".join(ops)

out = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__))
p1 = text(["Solar panels in winter", "In the north, production fell by half", "in December."])
p2 = text(["Spring brought it back.", "The array covers the house again."])
open(f"{out}/two-pages.pdf", "wb").write(build([p1, p2]))
open(f"{out}/no-text.pdf", "wb").write(build(["0.9 g 20 20 260 160 re f", "0.5 g 40 40 100 100 re f"]))
open(f"{out}/encrypted.pdf", "wb").write(build([p1], encrypt=b"sesame"))
for name in ["two-pages", "no-text", "encrypted"]:
    print(f"{name}.pdf", os.path.getsize(f"{out}/{name}.pdf"), "bytes")
