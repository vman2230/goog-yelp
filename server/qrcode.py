"""Zero-dependency QR Code generator (ISO/IEC 18004 Byte mode, EC Level M) and LAN IP helper."""

from __future__ import annotations

import re
import socket
import struct
import subprocess
import zlib
from xml.sax.saxutils import escape

# Version specs for Error Correction Level M (1..6):
# (data_codewords_total, num_blocks, data_per_block, ec_per_block, alignment_centers, remainder_bits)
_VERSION_SPECS_M: dict[int, tuple[int, int, int, int, list[int], int]] = {
    1: (16, 1, 16, 10, [], 0),
    2: (28, 1, 28, 16, [6, 18], 7),
    3: (44, 1, 44, 26, [6, 22], 7),
    4: (64, 2, 32, 18, [6, 26], 7),
    5: (86, 2, 43, 24, [6, 30], 7),
    6: (108, 4, 27, 16, [6, 34], 7),
}

# Precompute GF(256) exp/log tables with primitive polynomial 0x11d.
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator_poly(degree: int) -> list[int]:
    poly = [1]
    for i in range(degree):
        next_poly = [0] * (len(poly) + 1)
        factor = _GF_EXP[i]
        for j, coef in enumerate(poly):
            next_poly[j] ^= coef
            next_poly[j + 1] ^= _gf_mul(coef, factor)
        poly = next_poly
    return poly


def _rs_encode(data: list[int], ec_count: int) -> list[int]:
    gen = _rs_generator_poly(ec_count)
    buf = list(data) + [0] * ec_count
    for i in range(len(data)):
        coef = buf[i]
        if coef != 0:
            for j in range(1, len(gen)):
                buf[i + j] ^= _gf_mul(gen[j], coef)
    return buf[len(data) :]


def _select_version(byte_len: int) -> int:
    # Byte mode overhead: 4-bit mode + 8-bit count (v1..v9) + 4-bit terminator = 16 bits (2 bytes).
    for ver in range(1, 7):
        max_bytes = _VERSION_SPECS_M[ver][0] - 2
        if byte_len <= max_bytes:
            return ver
    raise ValueError(f"Text too long for QR v1-6 EC-M ({byte_len} bytes; max 106)")


def _encode_codewords(payload: bytes, version: int) -> list[int]:
    total_data, num_blocks, data_per_block, ec_per_block, _, _ = _VERSION_SPECS_M[version]
    bits: list[int] = []

    def push_bits(val: int, width: int) -> None:
        for shift in range(width - 1, -1, -1):
            bits.append((val >> shift) & 1)

    push_bits(0b0100, 4)  # Byte mode
    push_bits(len(payload), 8)
    for b in payload:
        push_bits(b, 8)

    capacity_bits = total_data * 8
    terminator = min(4, capacity_bits - len(bits))
    push_bits(0, terminator)
    while len(bits) % 8 != 0:
        bits.append(0)

    data_bytes: list[int] = []
    for i in range(0, len(bits), 8):
        val = 0
        for bit in bits[i : i + 8]:
            val = (val << 1) | bit
        data_bytes.append(val)

    pad_bytes = [0xEC, 0x11]
    pad_idx = 0
    while len(data_bytes) < total_data:
        data_bytes.append(pad_bytes[pad_idx % 2])
        pad_idx += 1

    data_blocks: list[list[int]] = []
    ec_blocks: list[list[int]] = []
    offset = 0
    for _ in range(num_blocks):
        blk = data_bytes[offset : offset + data_per_block]
        offset += data_per_block
        data_blocks.append(blk)
        ec_blocks.append(_rs_encode(blk, ec_per_block))

    interleaved: list[int] = []
    for i in range(data_per_block):
        for blk in data_blocks:
            interleaved.append(blk[i])
    for i in range(ec_per_block):
        for ec in ec_blocks:
            interleaved.append(ec[i])
    return interleaved


def _place_finder(grid: list[list[int | None]], reserved: list[list[bool]], r0: int, c0: int) -> None:
    size = len(grid)
    for dr in range(-1, 8):
        for dc in range(-1, 8):
            r, c = r0 + dr, c0 + dc
            if not (0 <= r < size and 0 <= c < size):
                continue
            if dr in (-1, 7) or dc in (-1, 7):
                val = 0
            elif dr in (0, 6) or dc in (0, 6) or (2 <= dr <= 4 and 2 <= dc <= 4):
                val = 1
            else:
                val = 0
            grid[r][c] = val
            reserved[r][c] = True


def _place_alignment(grid: list[list[int | None]], reserved: list[list[bool]], cr: int, cc: int) -> None:
    for dr in range(-2, 3):
        for dc in range(-2, 3):
            r, c = cr + dr, cc + dc
            if reserved[r][c]:
                return
    for dr in range(-2, 3):
        for dc in range(-2, 3):
            r, c = cr + dr, cc + dc
            val = 1 if (abs(dr) == 2 or abs(dc) == 2 or (dr == 0 and dc == 0)) else 0
            grid[r][c] = val
            reserved[r][c] = True


def _format_bits(mask: int) -> int:
    # EC Level M = 0b00
    data = (0b00 << 3) | mask
    rem = data << 10
    for shift in range(4, -1, -1):
        if rem & (1 << (shift + 10)):
            rem ^= 0x537 << shift
    return ((data << 10) | rem) ^ 0x5412


def _apply_format(grid: list[list[int]], mask: int) -> None:
    size = len(grid)
    bits = _format_bits(mask)
    for i in range(6):
        bit = (bits >> (14 - i)) & 1
        grid[8][i] = bit
        grid[size - 1 - i][8] = bit
    bit6 = (bits >> 8) & 1
    grid[8][7] = bit6
    grid[size - 7][8] = bit6
    bit7 = (bits >> 7) & 1
    grid[8][8] = bit7
    grid[8][size - 8] = bit7
    bit8 = (bits >> 6) & 1
    grid[7][8] = bit8
    grid[8][size - 7] = bit8
    for i in range(6):
        bit = (bits >> (5 - i)) & 1
        grid[5 - i][8] = bit
        grid[8][size - 6 + i] = bit


def _mask_condition(mask: int, r: int, c: int) -> bool:
    if mask == 0:
        return (r + c) % 2 == 0
    if mask == 1:
        return r % 2 == 0
    if mask == 2:
        return c % 3 == 0
    if mask == 3:
        return (r + c) % 3 == 0
    if mask == 4:
        return (r // 2 + c // 3) % 2 == 0
    if mask == 5:
        return ((r * c) % 2 + (r * c) % 3) == 0
    if mask == 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
    return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0


def _penalty(grid: list[list[int]]) -> int:
    size = len(grid)
    score = 0
    # Rule 1: runs of 5+ same color
    for r in range(size):
        run = 1
        for c in range(1, size):
            if grid[r][c] == grid[r][c - 1]:
                run += 1
            else:
                if run >= 5:
                    score += 3 + (run - 5)
                run = 1
        if run >= 5:
            score += 3 + (run - 5)
    for c in range(size):
        run = 1
        for r in range(1, size):
            if grid[r][c] == grid[r - 1][c]:
                run += 1
            else:
                if run >= 5:
                    score += 3 + (run - 5)
                run = 1
        if run >= 5:
            score += 3 + (run - 5)
    # Rule 2: 2x2 blocks
    for r in range(size - 1):
        for c in range(size - 1):
            v = grid[r][c]
            if v == grid[r][c + 1] == grid[r + 1][c] == grid[r + 1][c + 1]:
                score += 3
    # Rule 4: dark ratio
    dark = sum(sum(row) for row in grid)
    pct = (dark * 100) // (size * size)
    score += min(abs(pct - 50) // 5, 10) * 10
    return score


def generate_qr_matrix(text: str) -> list[list[int]]:
    """Generate a 2D matrix of 0/1 modules for the given text (UTF-8)."""
    payload = text.encode("utf-8")
    version = _select_version(len(payload))
    _, _, _, _, align_centers, remainder_bits = _VERSION_SPECS_M[version]
    size = 17 + 4 * version

    base: list[list[int | None]] = [[None] * size for _ in range(size)]
    reserved = [[False] * size for _ in range(size)]

    _place_finder(base, reserved, 0, 0)
    _place_finder(base, reserved, 0, size - 7)
    _place_finder(base, reserved, size - 7, 0)

    # Timing patterns
    for i in range(8, size - 8):
        val = 1 if i % 2 == 0 else 0
        if not reserved[6][i]:
            base[6][i] = val
            reserved[6][i] = True
        if not reserved[i][6]:
            base[i][6] = val
            reserved[i][6] = True

    # Alignment patterns
    for cr in align_centers:
        for cc in align_centers:
            _place_alignment(base, reserved, cr, cc)

    # Dark module
    base[4 * version + 9][8] = 1
    reserved[4 * version + 9][8] = True

    # Reserve format info strips
    for i in range(9):
        if i != 6:
            reserved[8][i] = True
            reserved[i][8] = True
    for i in range(1, 9):
        reserved[8][size - i] = True
    for i in range(1, 8):
        reserved[size - i][8] = True

    codewords = _encode_codewords(payload, version)
    stream: list[int] = []
    for cw in codewords:
        for shift in range(7, -1, -1):
            stream.append((cw >> shift) & 1)
    stream.extend([0] * remainder_bits)

    bit_idx = 0
    col = size - 1
    upward = True
    while col > 0:
        if col == 6:
            col -= 1
        row_range = range(size - 1, -1, -1) if upward else range(size)
        for row in row_range:
            for dc in (0, -1):
                c = col + dc
                if not reserved[row][c]:
                    base[row][c] = stream[bit_idx] if bit_idx < len(stream) else 0
                    bit_idx += 1
        upward = not upward
        col -= 2

    best_grid: list[list[int]] | None = None
    best_score = 10**9
    for mask in range(8):
        candidate = [
            [
                (
                    (base[r][c] or 0) ^ (1 if (not reserved[r][c] and _mask_condition(mask, r, c)) else 0)
                )
                for c in range(size)
            ]
            for r in range(size)
        ]
        _apply_format(candidate, mask)
        score = _penalty(candidate)
        if score < best_score:
            best_score = score
            best_grid = candidate

    assert best_grid is not None
    return best_grid


def qr_svg(text: str, module_px: int = 8, quiet: int = 4) -> str:
    """Render a crisp SVG QR code with a 4-module white quiet zone."""
    matrix = generate_qr_matrix(text)
    n = len(matrix)
    total = (n + quiet * 2) * module_px
    paths: list[str] = []
    for r, row in enumerate(matrix):
        for c, val in enumerate(row):
            if val:
                x = (c + quiet) * module_px
                y = (r + quiet) * module_px
                paths.append(f"M{x},{y}h{module_px}v{module_px}h-{module_px}z")
    d = "".join(paths)
    title = escape(text)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" '
        f'width="{total}" height="{total}" role="img" aria-label="QR code for {title}">'
        f'<rect width="100%" height="100%" fill="#ffffff"/>'
        f'<path d="{d}" fill="#000000"/>'
        f"</svg>"
    )


def qr_png(text: str, module_px: int = 10, quiet: int = 4) -> bytes:
    """Render a grayscale/RGBA PNG QR code with pure stdlib."""
    matrix = generate_qr_matrix(text)
    n = len(matrix)
    dim = (n + quiet * 2) * module_px
    raw_rows: list[bytes] = []
    for y in range(dim):
        mr = (y // module_px) - quiet
        row = bytearray([0])  # filter type 0
        for x in range(dim):
            mc = (x // module_px) - quiet
            dark = 0 <= mr < n and 0 <= mc < n and matrix[mr][mc] == 1
            val = 0 if dark else 255
            row.extend((val, val, val, 255))
        raw_rows.append(bytes(row))
    raw = b"".join(raw_rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", dim, dim, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def detect_lan_ip() -> str | None:
    """Detect the Mac's active LAN IPv4 address (works even in sandboxed shells)."""
    # 1. macOS ipconfig / ifconfig (does not require outbound network sockets)
    for iface in ("en0", "en1"):
        try:
            out = subprocess.check_output(
                ["ipconfig", "getifaddr", iface],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=1.5,
            ).strip()
            if out and not out.startswith("127."):
                return out
        except Exception:
            pass
    try:
        out = subprocess.check_output(
            ["ifconfig"], stderr=subprocess.DEVNULL, text=True, timeout=1.5
        )
        for match in re.finditer(r"inet (\d+\.\d+\.\d+\.\d+)", out):
            ip = match.group(1)
            if not ip.startswith("127.") and not ip.startswith("169.254."):
                return ip
    except Exception:
        pass

    # 2. Fallback UDP socket probe
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        sock.close()
    return None
