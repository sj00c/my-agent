"""In-place form filling for HWP 5.0 binary documents (.hwp) at the record level.

The document is never converted: the compound file is read, only the edited
``BodyText/Section*`` streams (and ``PrvText``, the plain-text preview) are
re-encoded, and every other stream is written back byte-identical. Inside an
edited section every record outside the edited paragraphs keeps its original
bytes (including its original header encoding).

Record-level rules (validated on real forms in Hancom Office HWP for Mac and with pyhwp):

* ``PARA_HEADER.nchars`` bit 31 marks the last paragraph of its list (section
  body, cell, text box). It is recomputed for every list whose paragraph set
  changes.
* ``PARA_HEADER`` control mask = OR of ``1 << code`` over the control
  characters in the text, excluding 13 (paragraph end).
* Edited paragraphs get a regenerated ``PARA_TEXT`` / ``PARA_CHAR_SHAPE`` /
  ``PARA_RANGE_TAG`` (range tags remapped through the edit); their ``PARA_LINE_SEG``
  layout cache is dropped (line-seg count 0). Hancom lays such paragraphs out again
  on load and pushes the following content down; keeping one copied seg instead
  made Hancom squeeze the whole new text onto that single cached line (overlapping
  glyphs). A same-length box tick (□→■) keeps the original layout cache. Empty
  paragraphs carry no ``PARA_TEXT`` record (as Hancom writes them).
* Cell ``LIST_HEADER`` paragraph counts follow inserted/deleted paragraphs; cloned
  paragraphs copy the source PARA_HEADER (para shape, style, instance id) without
  its page/column break bits and without any controls.
* Section-trailing memo lists (MEMO_LIST, level 1) are left untouched.
* ``set`` replaces character data only; every control stays in place (line breaks, tabs,
  fixed blanks, hyphens, fields, tables, pictures, form objects…). ``\\n``/``\\t`` in the new
  text map in order onto the paragraph's line breaks/tabs (lines beyond its line breaks
  become cloned paragraphs). A new text starting with the full text of leading char-shape
  runs (bullet "□ ", "① " …) keeps those runs; the rest takes the next run's shape.
  Text inside a 누름틀/field stays inside it.
* Fields: ``f:<name>`` for fields whose CTRL_DATA parameter set carries a name
  (item 0x4000); unnamed click-here fields are reached through their cell/paragraph.
* Form check boxes / radio buttons (``form`` control + FORM_OBJECT ``+cbt``/``+rbt``)
  are ``x:<Name>`` slots; ``check`` rewrites ``Value:int:N`` in the FORM_OBJECT
  property string (lengths kept consistent).
* PrvText is patched from a before/after rendering diff (Hancom's own preview
  layout is not reproducible exactly), capped at Hancom's ~1023 characters.
* inspect (rules shared with hwpx_patch): table captions (LIST_HEADER before the TABLE
  record) are "caption" slots ``<tableId>.caption`` (paragraphs ``….caption.pK``); drawing-object
  text (글상자) paragraphs are slots ``bN.pK`` with ``boxIndex``; objects in a paragraph/cell
  (pic, rect, equation, checkBtn…) are listed as ``objects`` and `` {pic×1}`` in the outline;
  cells carry ``header`` (leading header rows / repeated header rows) and ``decorative``
  (empty band/spacer cells); labels = row label + column header path, instructions skipped.
"""

from __future__ import annotations

import collections
import os
import re
import struct
import tempfile
import zlib
from difflib import SequenceMatcher

from hwpx.hwp5.cfb import CompoundFile, build_compound_file, storage_times

__all__ = ["inspect", "fill"]

# -- constants -------------------------------------------------------------------

_SIG = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
_TAG_ID_MAPPINGS = 17
_TAG_FACE_NAME = 19
_TAG_CHAR_SHAPE = 21
_TAG_PARA_SHAPE = 25
_TAG_STYLE = 26
_PARA_HEADER = 66
_PARA_TEXT = 67
_PARA_CHAR_SHAPE = 68
_PARA_LINE_SEG = 69
_PARA_RANGE_TAG = 70
_CTRL_HEADER = 71
_LIST_HEADER = 72
_SHAPE_COMPONENT = 76
_TABLE = 77
_CTRL_DATA = 87
_FORM_OBJECT = 91
_MEMO_LIST = 93

_EXT_CTRL = frozenset((1, 2, 3, 11, 12, 14, 15, 16, 17, 18, 21, 22, 23))
_INL_CTRL = frozenset((4, 5, 6, 7, 8, 9, 19, 20))
_TEXTLIKE_CHAR = {10: "\n", 24: "-", 30: " ", 31: " "}
_DEFAULT_TAB = (9, 4000, 0, 256, 0, 0, 0, 9)
_LAST_BIT = 0x80000000
_RED = 0x000000FF  # COLORREF 0x00BBGGRR
# A Hancom memo is a field: begin/end chars in the text, a "%unk" CTRL_HEADER whose command is
# MEMO/65535/<n>/<FILETIME low>/<FILETIME high>/<author>/\;; and a MEMO_LIST <n> group after the section body.
# The char layouts are copied from memos Hancom wrote (the end char carries the memo number at [5]).
_MEMO_BEGIN = (3, 0x6D65, 0x2525, 0, 0, 0, 0, 3)
_MEMO_END = (4, 0x6D65, 0x0025, 0xFF01, 0x00FF, 0, 0, 4)
_MEMO_AUTHOR = "My-bot"


def _memo_command(data: bytes) -> str | None:
    if data[:4] != b"knu%" or len(data) < 11:
        return None
    n = struct.unpack_from("<H", data, 9)[0]
    cmd = data[11 : 11 + 2 * n].decode("utf-16-le", "replace")
    return cmd if cmd.startswith("MEMO/") else None


def _memo_numbers(recs) -> list[int]:
    out = []
    for r in recs:
        if r.tag == _MEMO_LIST and len(r.data) >= 4:
            out.append(struct.unpack_from("<I", r.data, 0)[0])
        elif r.tag == _CTRL_HEADER:
            cmd = _memo_command(r.data)
            parts = cmd.split("/") if cmd else []
            if len(parts) > 2 and parts[2].isdigit():
                out.append(int(parts[2]))
    return out


def _memo_ctrl(n: int) -> bytes:
    import time

    ft = int((time.time() + 11644473600) * 10_000_000)
    cmd = f"MEMO/65535/{n}/{ft & 0xFFFFFFFF}/{ft >> 32}/{_MEMO_AUTHOR}/\\;;".encode("utf-16-le")
    field_id = 0x6D000000 | (n & 0xFFFFFF)
    return b"knu%" + b"\x01\x80\x00\x00\x00" + struct.pack("<H", len(cmd) // 2) + cmd + struct.pack("<II", field_id, n)
_MM = 25.4 / 7200.0

_PLACEHOLDER = re.compile(
    r"○○|ㅇㅇ|OOO|ＯＯＯ|〇〇|000|기관명|부서명|성\s*명|\(작성\)|예시|홍길동|xx|XX|___|＿＿|□□"
)
_OUTLINE_CAP = 60000


class HwpFormError(Exception):
    pass


# -- records ----------------------------------------------------------------------


class _Rec:
    __slots__ = ("tag", "level", "data", "raw")

    def __init__(self, tag: int, level: int, data: bytes, raw: bytes | None = None):
        self.tag = tag
        self.level = level
        self.data = data
        self.raw = raw

    def encode(self) -> bytes:
        if self.raw is not None:
            return self.raw
        return _encode(self.tag, self.level, self.data)


def _encode(tag: int, level: int, data: bytes) -> bytes:
    size = len(data)
    if size >= 0xFFF:
        return struct.pack("<II", tag | (level << 10) | (0xFFF << 20), size) + data
    return struct.pack("<I", tag | (level << 10) | (size << 20)) + data


def _parse_records(buf: bytes, what: str) -> list[_Rec]:
    out: list[_Rec] = []
    i, n = 0, len(buf)
    while i < n:
        if i + 4 > n:
            raise HwpFormError(f"{what}: truncated record header at {i}")
        head = int.from_bytes(buf[i : i + 4], "little")
        j = i + 4
        size = head >> 20
        if size == 0xFFF:
            if j + 4 > n:
                raise HwpFormError(f"{what}: truncated record size at {i}")
            size = int.from_bytes(buf[j : j + 4], "little")
            j += 4
        if j + size > n:
            raise HwpFormError(f"{what}: record at {i} runs past the stream end")
        out.append(_Rec(head & 0x3FF, (head >> 10) & 0x3FF, buf[j : j + size], buf[i : j + size]))
        i = j + size
    return out


# -- container --------------------------------------------------------------------


class _Container:
    """The compound file with its decoded FileHeader, DocInfo and sections."""

    def __init__(self, path: str):
        with open(path, "rb") as fh:
            blob = fh.read()
        if blob[:8] != _SIG:
            raise HwpFormError("not an HWP 5.0 file (no compound-file signature); HWP 3.x / HWPX / other formats are not handled here")
        try:
            self.cf = CompoundFile(blob)
        except Exception as exc:  # damaged container
            raise HwpFormError(f"cannot read compound file: {exc}") from exc
        if not self.cf.has_stream("FileHeader"):
            raise HwpFormError("not an HWP 5.0 document (FileHeader stream missing)")
        header = self.cf.read("FileHeader")
        if not header.startswith(b"HWP Document File"):
            raise HwpFormError("FileHeader signature is not 'HWP Document File'")
        self.version = tuple(header[32:36][::-1])
        flags = struct.unpack_from("<I", header, 36)[0]
        self.flags = flags
        if flags & 0x2:
            raise HwpFormError("password-protected (encrypted) HWP document; refusing")
        if flags & 0x4 or any(p.startswith("ViewText/") for p in self.cf.stream_paths()):
            raise HwpFormError("distribution (배포용) HWP document; its body is encrypted, refusing")
        if flags & 0x10 or flags & 0x100 or flags & 0x400:
            raise HwpFormError("DRM / certificate-encrypted HWP document; refusing")
        self.compressed = bool(flags & 0x1)
        sections = []
        k = 0
        while self.cf.has_stream(f"BodyText/Section{k}"):
            sections.append(f"BodyText/Section{k}")
            k += 1
        if not sections:
            raise HwpFormError("no BodyText/Section0 stream")
        self.section_paths = sections
        self.sections = [_parse_records(self._decode(p), p) for p in sections]
        for p, recs in zip(sections, self.sections):
            for i, r in enumerate(recs[:-1]):
                # Hancom stores an empty paragraph without PARA_TEXT; a text record holding only the end mark
                # makes Hancom refuse the whole file ("파일이 손상되었습니다").
                if r.tag == _PARA_HEADER and recs[i + 1].tag == _PARA_TEXT and recs[i + 1].data == b"\r\x00":
                    raise HwpFormError(f"{p}: empty paragraph carries a PARA_TEXT record; Hancom reports this file as damaged")
        self.docinfo_recs = _parse_records(self._decode("DocInfo"), "DocInfo")
        self.docinfo = _DocInfo(self.docinfo_recs)

    def _decode(self, path: str) -> bytes:
        data = self.cf.read(path)
        if not self.compressed:
            return data
        try:
            d = zlib.decompressobj(-15)
            out = d.decompress(data, 512 * 1024 * 1024)
            if d.unconsumed_tail:
                raise HwpFormError(f"{path}: inflated stream too large")
            return out
        except zlib.error as exc:
            raise HwpFormError(f"{path}: cannot inflate ({exc})") from exc

    def encode_stream(self, raw: bytes) -> bytes:
        if not self.compressed:
            return raw
        c = zlib.compressobj(9, zlib.DEFLATED, -15)
        return c.compress(raw) + c.flush()

    def write(self, out: str, replaced: dict[str, bytes]) -> None:
        cf = self.cf
        by_sid = {}
        for p in cf.stream_paths():
            by_sid[cf.entry(p).sid] = p
        streams = [(p, replaced.get(p) if p in replaced else cf.read(p)) for _, p in sorted(by_sid.items())]
        blob = build_compound_file(
            streams,
            storage_times=storage_times(cf),
            root_modified=cf.root.modified,
            root_clsid=cf.root.clsid,
        )
        with open(out, "wb") as fh:
            fh.write(blob)


class _DocInfo:
    def __init__(self, recs: list[_Rec]):
        counts: list[int] = []
        faces: list[str] = []
        self.char_shapes: list[bytes] = []
        self.para_shapes: list[bytes] = []
        self.styles: list[tuple[str, int, int]] = []  # (name, para shape, char shape) by style id
        for r in recs:
            if r.tag == _TAG_ID_MAPPINGS:
                counts = list(struct.unpack_from(f"<{len(r.data) // 4}i", r.data))
            elif r.tag == _TAG_FACE_NAME:
                n = struct.unpack_from("<H", r.data, 1)[0]
                faces.append(r.data[3 : 3 + 2 * n].decode("utf-16-le", "replace"))
            elif r.tag == _TAG_CHAR_SHAPE:
                self.char_shapes.append(r.data)
            elif r.tag == _TAG_PARA_SHAPE:
                self.para_shapes.append(r.data)
            elif r.tag == _TAG_STYLE:
                # STYLE: name, English name (WORD length + UTF-16), kind, next style, lang id, para shape, char shape
                d = r.data
                try:
                    n = struct.unpack_from("<H", d, 0)[0]
                    name = d[2 : 2 + 2 * n].decode("utf-16-le", "replace")
                    o = 2 + 2 * n
                    o += 2 + 2 * struct.unpack_from("<H", d, o)[0]
                    ps, cs = struct.unpack_from("<HH", d, o + 4)
                except struct.error:
                    name, ps, cs = "", 0, 0
                self.styles.append((name, ps, cs))
        # FACE_NAME records come grouped by language: hangul, latin, hanja, japanese, other, symbol, user
        self.faces_by_lang: list[list[str]] = []
        pos = 0
        lang_counts = counts[1:8] if len(counts) >= 8 else [len(faces)]
        for c in lang_counts:
            self.faces_by_lang.append(faces[pos : pos + max(c, 0)])
            pos += max(c, 0)

    def face(self, lang: int, fid: int) -> str | None:
        if lang < len(self.faces_by_lang) and 0 <= fid < len(self.faces_by_lang[lang]):
            return self.faces_by_lang[lang][fid]
        return None

    def font(self, cs_id: int | None) -> dict | None:
        if cs_id is None or not 0 <= cs_id < len(self.char_shapes):
            return None
        d = self.char_shapes[cs_id]
        if len(d) < 50:
            return None
        face_ids = struct.unpack_from("<7H", d, 0)
        ratio = d[14]
        spacing = struct.unpack_from("<b", d, 21)[0]
        rel = d[28] or 100
        base = struct.unpack_from("<i", d, 42)[0]
        attr = struct.unpack_from("<I", d, 46)[0]
        return {
            "name": self.face(0, face_ids[0]),
            "sizePt": round(base / 100.0 * rel / 100.0, 2),
            "bold": bool(attr & 0x2),
            "ratio": ratio,
            "spacing": spacing,
        }

    def fonts_used(self) -> list[str]:
        seen: list[str] = []
        for d in self.char_shapes:
            if len(d) < 14:
                continue
            for lang, fid in enumerate(struct.unpack_from("<7H", d, 0)):
                name = self.face(lang, fid)
                if name and name not in seen:
                    seen.append(name)
        return seen

    # CHAR_SHAPE layout: face ids 7xWORD @0, ratios 7xBYTE @14, spacings 7xINT8 @21, relative sizes @28,
    # offsets @35, base size INT32 @42, attributes UINT32 @46, text colour COLORREF @52.
    # Attributes: bit0 italic, bit1 bold, bits2-3 underline type (2 = centre, the old strikeout),
    # bits4-7 underline line, bits18-20 strikeout, bits26-29 strikeout line, bit15/16 super/subscript.
    # Line code 15 ("3D") is what Hancom writes for "no line" (598 of 610 struck-flagged shapes in the corpus).
    @staticmethod
    def _shape_fields(d: bytes) -> tuple[int, int]:
        return struct.unpack_from("<I", d, 46)[0], struct.unpack_from("<I", d, 52)[0] & 0xFFFFFF

    @staticmethod
    def _has_line(attr: int) -> bool:
        ul_type, ul_line = (attr >> 2) & 0x3, (attr >> 4) & 0xF
        underline = ul_type in (1, 3) or (ul_type == 2 and ul_line != 15)
        strike = bool((attr >> 18) & 0x7) and ((attr >> 26) & 0xF) != 15
        return underline or strike

    def is_guide_style(self, cs_id: int) -> bool:
        """Guide/example style: italic, or a text colour that is neither black nor near-white
        (white labels on dark cell fills are not guides)."""

        d = self.char_shapes[cs_id] if 0 <= cs_id < len(self.char_shapes) else b""
        if len(d) < 56:
            return False
        attr, color = self._shape_fields(d)
        near_white = all(((color >> s) & 0xFF) >= 0xE0 for s in (0, 8, 16))
        return bool(attr & 0x1) or (color != 0 and not near_white)

    def is_plain_style(self, cs_id: int) -> bool:
        """Black, upright, no visible underline/strikeout, no super/subscript."""

        d = self.char_shapes[cs_id] if 0 <= cs_id < len(self.char_shapes) else b""
        if len(d) < 56:
            return True
        attr, color = self._shape_fields(d)
        return not (attr & 0x1 or attr & (0x3 << 15) or self._has_line(attr) or color)

    def plain_candidates(self, cs_id: int) -> list[tuple[int, int]]:
        """Existing plain shapes (``is_plain_style``) with the same faces/ratios/spacings/size/bold.

        Returns (id, number of other differing attribute bits/bytes) pairs.
        """

        src = self.char_shapes[cs_id] if 0 <= cs_id < len(self.char_shapes) else b""
        if len(src) < 56:
            return []
        s_attr = struct.unpack_from("<I", src, 46)[0]
        ignore = 0x1 | 0x2 | 0xFC | (0x3 << 15) | (0x7 << 18) | (0xF << 26)
        out = []
        for k, d in enumerate(self.char_shapes):
            if k == cs_id or len(d) < 56 or not self.is_plain_style(k):
                continue
            attr = struct.unpack_from("<I", d, 46)[0]
            if d[0:28] != src[0:28] or d[42:46] != src[42:46] or (attr & 0x2) != (s_attr & 0x2):
                continue
            diff = sum(1 for a, b in zip(d[28:42], src[28:42]) if a != b)
            diff += bin((attr ^ s_attr) & ~ignore & 0xFFFFFFFF).count("1")
            diff += sum(1 for a, b in zip(d[56:], src[56:]) if a != b) + abs(len(d) - len(src))
            out.append((k, diff))
        return out

    def line_spacing(self, ps_id: int) -> int | None:
        if not 0 <= ps_id < len(self.para_shapes):
            return None
        d = self.para_shapes[ps_id]
        if len(d) >= 54:
            kind = struct.unpack_from("<I", d, 46)[0] & 0x1F
            value = struct.unpack_from("<I", d, 50)[0]
        elif len(d) >= 28:
            kind = struct.unpack_from("<I", d, 0)[0] & 0x3
            value = struct.unpack_from("<i", d, 24)[0]
        else:
            return None
        return value if kind == 0 else None


# -- paragraph model ----------------------------------------------------------------

# token kinds
_T = 0  # one plain text wchar
_C = 1  # one-wchar char control (10, 24, 30, 31, ... except 13)
_X = 2  # 8-wchar inline/extended control
_E = 3  # paragraph end (13)


class _Tok:
    __slots__ = ("kind", "units", "shape", "opos", "anchor")

    def __init__(self, kind, units, shape, opos, anchor=None):
        self.kind = kind
        self.units = units
        self.shape = shape
        self.opos = opos  # original position (wchar offset) or None for new tokens
        self.anchor = anchor  # for new tokens: original position they replace

    @property
    def code(self) -> int | None:
        return self.units[0] if self.kind != _T else None

    def key(self):
        return self.opos if self.opos is not None else self.anchor


def _tokenize(units: tuple[int, ...]) -> list[_Tok]:
    toks: list[_Tok] = []
    i, n = 0, len(units)
    while i < n:
        c = units[i]
        if c < 32:
            if c in _EXT_CTRL or c in _INL_CTRL:
                toks.append(_Tok(_X, units[i : i + 8], None, i))
                i += 8
                continue
            toks.append(_Tok(_E if c == 13 else _C, (c,), None, i))
        else:
            toks.append(_Tok(_T, (c,), None, i))
        i += 1
    return toks


def _units_to_str(units) -> str:
    return struct.pack(f"<{len(units)}H", *units).decode("utf-16-le", "surrogatepass")


def _str_to_units(s: str) -> tuple[int, ...]:
    b = s.encode("utf-16-le", "surrogatepass")
    return struct.unpack(f"<{len(b) // 2}H", b)


def _plain(toks: list[_Tok]) -> str:
    """Text as an independent reader sees it: plain characters and tabs only."""

    units = [t.units[0] if t.kind == _T else 9 for t in toks if t.kind == _T or (t.kind == _X and t.code == 9)]
    return _units_to_str(units) if units else ""


class _Para:
    def __init__(self, sec: int, idx: int, end: int, recs: list[_Rec]):
        self.sec = sec
        self.idx = idx
        self.end = end
        h = recs[idx]
        self.level = h.level
        self.hdr = h.data
        self.nchars_raw, self.mask = struct.unpack_from("<II", h.data, 0)
        self.para_shape = struct.unpack_from("<H", h.data, 8)[0]
        self.lst: _List | None = None
        self.id: str | None = None
        self.cell: _Cell | None = None
        self.new = False
        self.deleted = False
        self.dirty = False
        self.relayout = False
        self.text_rec = self.cs_rec = self.ls_rec = self.rt_rec = None
        self.ctrls: list[int] = []
        lvl = self.level + 1
        for j in range(idx + 1, end):
            r = recs[j]
            if r.level != lvl:
                continue
            if r.tag == _PARA_TEXT and self.text_rec is None:
                self.text_rec = j
            elif r.tag == _PARA_CHAR_SHAPE and self.cs_rec is None:
                self.cs_rec = j
            elif r.tag == _PARA_LINE_SEG and self.ls_rec is None:
                self.ls_rec = j
            elif r.tag == _PARA_RANGE_TAG and self.rt_rec is None:
                self.rt_rec = j
            elif r.tag == _CTRL_HEADER:
                self.ctrls.append(j)
        units = (13,)
        if self.text_rec is not None:
            d = recs[self.text_rec].data
            units = struct.unpack(f"<{len(d) // 2}H", d[: len(d) // 2 * 2])
        self.toks = _tokenize(units)
        runs = []
        if self.cs_rec is not None:
            d = recs[self.cs_rec].data
            runs = [struct.unpack_from("<II", d, 8 * k) for k in range(len(d) // 8)]
        if not runs:
            runs = [(0, 0)]
        k = 0
        for t in self.toks:
            while k + 1 < len(runs) and runs[k + 1][0] <= t.opos:
                k += 1
            t.shape = runs[k][1]
        self.lineseg = recs[self.ls_rec].data if self.ls_rec is not None else None
        self.ranges: list[tuple[int, int, int]] = []
        if self.rt_rec is not None:
            d = recs[self.rt_rec].data
            self.ranges = [struct.unpack_from("<III", d, 12 * k) for k in range(len(d) // 12)]
        # extended controls in text order <-> CTRL_HEADER records in order
        self.ext_ctrl: dict[int, int] = {}
        k = 0
        for t in self.toks:
            if t.kind == _X and t.code in _EXT_CTRL:
                if k < len(self.ctrls):
                    self.ext_ctrl[t.opos] = self.ctrls[k]
                k += 1

    # text helpers
    def display(self, toks=None) -> str:
        out = []
        for t in toks if toks is not None else self.toks:
            if t.kind == _T:
                out.append(t.units[0])
            elif t.kind == _C and t.code in _TEXTLIKE_CHAR:
                out.append(ord(_TEXTLIKE_CHAR[t.code]))
            elif t.kind == _X and t.code == 9:
                out.append(9)
        return _units_to_str(out) if out else ""

    def first_text_shape(self) -> int:
        for t in self.toks:
            if t.kind == _T:
                return t.shape
        return self.toks[-1].shape if self.toks else 0

    def has_ext(self, kinds: tuple[bytes, ...] | None = None, recs=None) -> bool:
        for t in self.toks:
            if t.kind == _X and t.code in _EXT_CTRL:
                if kinds is None:
                    return True
                ci = self.ext_ctrl.get(t.opos)
                if ci is not None and recs is not None and recs[ci].data[:4][::-1] in kinds:
                    return True
        return False


class _List:
    def __init__(self, kind: str, sec: int, lh: int | None, owner=None):
        self.kind = kind  # "body" | "cell" | "caption" | "box" | "other" (header/footer/note/object caption)
        self.sec = sec
        self.lh = lh  # LIST_HEADER record index
        self.owner = owner  # _Cell / _Caption / _Box
        self.paras: list[_Para] = []
        self.changed = False


class _Cell:
    def __init__(self, table, lst, data: bytes):
        self.table = table
        self.lst = lst
        self.flags = struct.unpack_from("<H", data, 6)[0]  # 0x4 header cell (hwpx tc header="1")
        self.col, self.row, self.colspan, self.rowspan = struct.unpack_from("<4H", data, 8)
        self.width, self.height = struct.unpack_from("<II", data, 16)
        self.margins = struct.unpack_from("<4H", data, 24) if len(data) >= 32 else (0, 0, 0, 0)
        self.id = ""
        self.nested = 0  # tables found inside this cell so far

    def box(self) -> dict:
        return {
            "widthMm": round(self.width * _MM, 1),
            "heightMm": round(self.height * _MM, 1),
            "marginsMm": [round(m * _MM, 1) for m in self.margins],
        }


class _Table:
    def __init__(self, sec: int, ctrl: int):
        self.sec = sec
        self.ctrl = ctrl
        self.rows = self.cols = 0
        self.cells: list[_Cell] = []
        self.caption: _Caption | None = None
        self.para: _Para | None = None  # paragraph holding the table
        self.id = ""


class _Caption:
    """A table caption: the LIST_HEADER (and paragraphs) before the TABLE record."""

    def __init__(self, table: _Table, lst: _List):
        self.table = table
        self.lst = lst
        self.id = f"{table.id}.caption"


class _Box:
    """A drawing object's text (글상자): shape size from the object header, margins from its LIST_HEADER."""

    def __init__(self, index: int, lst: _List, para: _Para, size: tuple[int, int], lh: bytes):
        self.index = index
        self.lst = lst
        self.para = para  # paragraph anchoring the object
        self.width, self.height = size
        self.margins = struct.unpack_from("<4H", lh, 8) if len(lh) >= 16 else (0, 0, 0, 0)

    def box(self) -> dict:
        return {
            "widthMm": round(self.width * _MM, 1),
            "heightMm": round(self.height * _MM, 1),
            "marginsMm": [round(m * _MM, 1) for m in self.margins],
        }


# object markers, named like hwpx run children
_SHAPE_NAMES = {
    "$rec": "rect", "$ell": "ellipse", "$arc": "arc", "$pol": "polygon", "$lin": "line", "$cur": "curve",
    "$col": "connectLine", "$con": "container", "$pic": "pic", "$ole": "ole", "$tat": "textart", "$vid": "video",
}
_FORM_NAMES = {
    b"+cbt": "checkBtn", b"+rbt": "radioBtn", b"+cmb": "comboBox", b"+edt": "edit", b"+btn": "btn",
    b"+lbx": "listBox", b"+lst": "listBox", b"+scb": "scrollBar",
}
_CTRL_NAMES = {b"eqed": "equation", b"tdut": "dutmal", b"tcps": "compose"}


class _Field:
    def __init__(self, name: str, para: _Para, begin: _Tok, help_text: str | None):
        self.name = name
        self.para = para
        self.begin = begin  # FIELD_BEGIN token
        self.end: _Tok | None = None  # FIELD_END token (same paragraph) or None
        self.help = help_text

    def span(self) -> tuple[int, int]:
        """Token index range strictly between the field's begin and end tokens."""

        toks = self.para.toks
        lo = next(i for i, t in enumerate(toks) if t is self.begin)
        hi = next(i for i, t in enumerate(toks) if t is self.end)
        return lo + 1, hi


class _Check:
    """A form check box / radio button (CTRL_HEADER 'form' + FORM_OBJECT record)."""

    def __init__(self, sec: int, rec: int, para: _Para, typ: bytes, props: str):
        self.sec = sec
        self.rec = rec  # FORM_OBJECT record index
        self.para = para
        self.typ = typ  # b"+cbt" check box, b"+rbt" radio button
        self.name = _prop(props, "Name") or ""
        self.caption = _prop(props, "Caption") or ""
        self.group = _prop(props, "GroupName") or ""
        m = re.search(r"\bValue:int:(-?\d+)", props)
        self.checked = bool(m and int(m.group(1)) == 1)
        self.id = ""


def _form_props(data: bytes) -> tuple[bytes, str] | None:
    """FORM_OBJECT payload: type id (4) x2, UINT32 length, WORD length, WCHAR properties[length]."""

    if len(data) < 14:
        return None
    n = struct.unpack_from("<H", data, 12)[0]
    if len(data) < 14 + 2 * n:
        return None
    return data[:4][::-1], data[14 : 14 + 2 * n].decode("utf-16-le", "replace")


def _prop(props: str, key: str) -> str | None:
    m = re.search(rf"\b{key}:wstring:(\d+):", props)
    if not m:
        return None
    return props[m.end() : m.end() + int(m.group(1))]


def _form_set_value(data: bytes, value: int) -> bytes:
    """FORM_OBJECT payload with ``Value:int:`` replaced; enclosing set length and string lengths kept consistent."""

    typ_props = _form_props(data)
    if typ_props is None:
        raise HwpFormError("unreadable form object record")
    props = typ_props[1]
    m = re.search(r"\bValue:int:(-?\d+)", props)
    if not m:
        raise HwpFormError("form object has no Value property")
    new = str(value)
    delta = len(new) - len(m.group(1))
    props = props[: m.start(1)] + new + props[m.end(1) :]
    if delta:
        # the nearest "...Set:set:N:" before Value counts the characters of its body
        sets = [s for s in re.finditer(r"Set:set:(\d+):", props) if s.end() <= m.start()]
        if not sets:
            raise HwpFormError("form object Value is outside a property set")
        s = sets[-1]
        props = props[: s.start(1)] + str(int(s.group(1)) + delta) + props[s.end(1) :]
    out = bytearray(data[:14])
    struct.pack_into("<IH", out, 8, len(props), len(props))
    return bytes(out) + props.encode("utf-16-le") + data[14 + 2 * struct.unpack_from("<H", data, 12)[0] :]


class _Model:
    """Paragraph / table / field tree of all sections, with document-order ids."""

    def __init__(self, cont: _Container):
        self.cont = cont
        self.paras: list[_Para] = []
        self.lists: list[_List] = []
        self.tables: list[_Table] = []
        self.fields: list[_Field] = []
        self.by_id: dict[str, object] = {}
        self.order: list[tuple[str, object]] = []  # reading order: ("para"|"table"|"cell"|"field"|"check", obj)
        self.checks: list[_Check] = []
        self._top_tables = 0
        self._body_counter = 0
        self.boxes: list[_Box] = []
        self._hf = 0  # >0 while inside a header/footer/note: its drawing objects are not boxes
        for s, recs in enumerate(cont.sections):
            body = _List("body", s, None)
            self.lists.append(body)
            # memos (MEMO_LIST at level 1 and their paragraphs) trail the section body
            stop = next((j for j, r in enumerate(recs) if r.tag == _MEMO_LIST and r.level == 1), len(recs))
            end = self._walk_list(s, recs, 0, stop, 0, body, None, None)
            if end != stop:
                raise HwpFormError(f"Section{s}: unexpected record at {end} (tag {recs[end].tag}, level {recs[end].level})")

    # walk paragraphs at `level` from i until a record with level < level or count reached
    def _walk_list(
        self, s, recs, i, stop, level, lst: _List, cell: _Cell | None, count: int | None, parent: _Para | None = None
    ) -> int:
        n = 0
        while i < stop and (count is None or n < count):
            r = recs[i]
            if r.level < level:
                break
            if r.level > level or r.tag != _PARA_HEADER:
                if r.level == level and r.tag == _LIST_HEADER:
                    break
                raise HwpFormError(f"Section{s}: unexpected record tag {r.tag} at {i}")
            j = i + 1
            while j < stop and recs[j].level > level:
                j += 1
            p = _Para(s, i, j, recs)
            p.lst = lst
            p.cell = cell
            p.parent = parent  # paragraph holding the table/object this list belongs to
            p.objects = collections.Counter()
            lst.paras.append(p)
            self.paras.append(p)
            k = len(lst.paras) - 1
            if lst.kind == "body":
                p.id = f"p{self._body_counter}"
                self._body_counter += 1
            elif lst.kind == "cell" and cell is not None:
                p.id = f"{cell.id}.p{k}"
            elif lst.kind == "caption":
                p.id = f"{lst.owner.id}.p{k}"
            elif lst.kind == "box":
                p.id = f"b{lst.owner.index}.p{k}"
            if p.id:
                self.by_id[p.id] = p
            self.order.append(("para", p))
            self._walk_ctrls(s, recs, p, cell)
            self._collect_fields(p, recs)
            n += 1
            i = j
        return i

    def _walk_ctrls(self, s, recs, p: _Para, cell: _Cell | None):
        for ci in p.ctrls:
            cend = ci + 1
            lvl = recs[ci].level
            while cend < p.end and recs[cend].level > lvl:
                cend += 1
            kind = recs[ci].data[:4][::-1]
            if kind == b"tbl ":
                t = _Table(s, ci)
                t.para = p
                if cell is None:
                    t.id = f"t{self._top_tables}"
                    self._top_tables += 1
                else:
                    t.id = f"{cell.id}.t{cell.nested}"
                    cell.nested += 1
                self.tables.append(t)
                self.by_id[t.id] = t
                self.order.append(("table", t))
                self._walk_table(s, recs, t, ci, cend, p)
                continue
            name = _CTRL_NAMES.get(kind)
            if kind == b"gso ":
                comp = next((recs[j] for j in range(ci + 1, cend) if recs[j].tag == _SHAPE_COMPONENT and recs[j].level == lvl + 1), None)
                name = _SHAPE_NAMES.get(comp.data[:4][::-1].decode("latin-1")) if comp is not None and len(comp.data) >= 4 else None
            elif kind == b"form":
                fo = next((recs[j] for j in range(ci + 1, cend) if recs[j].tag == _FORM_OBJECT), None)
                name = _FORM_NAMES.get(fo.data[:4][::-1]) if fo is not None else None
                self._add_check(s, recs, p, ci, cend)
            if name:
                p.objects[name] += 1
            if kind in (b"head", b"foot", b"fn  ", b"en  "):
                self._hf += 1
                self._walk_other(s, recs, ci, cend, cell, p, kind == b"gso ")
                self._hf -= 1
            elif kind != b"form":
                self._walk_other(s, recs, ci, cend, cell, p, kind == b"gso ")

    def _add_check(self, s, recs, p: _Para, ci: int, cend: int):
        for j in range(ci + 1, cend):
            r = recs[j]
            if r.tag != _FORM_OBJECT or r.level != recs[ci].level + 1:
                continue
            parsed = _form_props(r.data)
            if parsed is None or parsed[0] not in (b"+cbt", b"+rbt"):
                return
            c = _Check(s, j, p, parsed[0], parsed[1])
            base = f"x:{c.name or 'check'}"
            c.id = base
            k = 2
            while c.id in self.by_id:
                c.id = f"{base}#{k}"
                k += 1
            self.checks.append(c)
            self.by_id[c.id] = c
            self.order.append(("check", c))
            return

    def _walk_table(self, s, recs, t: _Table, ci: int, cend: int, holder: _Para):
        lvl = recs[ci].level + 1
        j = ci + 1
        seen_table = False
        while j < cend:
            r = recs[j]
            if r.level == lvl and r.tag == _TABLE:
                if len(r.data) >= 8:
                    t.rows, t.cols = struct.unpack_from("<HH", r.data, 4)
                seen_table = True
                j += 1
            elif r.level == lvl and r.tag == _LIST_HEADER and not seen_table:
                # the caption list precedes the TABLE record
                lst = _List("caption", s, j)
                cap = _Caption(t, lst)
                lst.owner = cap
                t.caption = cap
                self.lists.append(lst)
                self.by_id[cap.id] = cap
                self.order.append(("caption", cap))
                count = struct.unpack_from("<H", r.data, 0)[0]
                j = self._walk_list(s, recs, j + 1, cend, lvl, lst, None, count, holder)
            elif r.level == lvl and r.tag == _LIST_HEADER:
                if len(r.data) < 24:
                    raise HwpFormError(f"Section{s}: short cell LIST_HEADER at {j}")
                lst = _List("cell", s, j)
                c = _Cell(t, lst, r.data)
                lst.owner = c
                self.lists.append(lst)
                c.id = f"{t.id}.r{c.row}.c{c.col}"
                t.cells.append(c)
                self.by_id[c.id] = c
                self.order.append(("cell", c))
                count = struct.unpack_from("<H", r.data, 0)[0]
                j = self._walk_list(s, recs, j + 1, cend, lvl, lst, c, count, holder)
            else:
                j += 1

    def _walk_other(self, s, recs, ci: int, cend: int, cell: _Cell | None, holder: _Para, drawing: bool):
        """Lists under other controls: headers/footers/notes, object captions, drawing text (boxes)."""

        j = ci + 1
        while j < cend:
            r = recs[j]
            if r.tag == _LIST_HEADER and j + 1 < cend and recs[j + 1].tag == _PARA_HEADER and recs[j + 1].level == r.level:
                count = struct.unpack_from("<H", r.data, 0)[0] if len(r.data) >= 2 else None
                # drawing text hangs under the shape component (deeper than the object's own caption list)
                if drawing and not self._hf and r.level > recs[ci].level + 1:
                    lst = _List("box", s, j)
                    box = _Box(len(self.boxes), lst, holder, self._shape_size(recs, ci, j), r.data)
                    lst.owner = box
                    self.boxes.append(box)
                else:
                    lst = _List("other", s, j)
                self.lists.append(lst)
                j = self._walk_list(s, recs, j + 1, cend, r.level, lst, cell, count, holder)
            else:
                j += 1

    @staticmethod
    def _shape_size(recs, ci: int, lh: int) -> tuple[int, int]:
        """Displayed size of the shape owning the text list at `lh`: its SHAPE_COMPONENT current width/height
        (a top-level component repeats its kind id first, so the fields sit 4 bytes later), else the object's."""

        k = lh - 1
        while k > ci and recs[k].level >= recs[lh].level:
            k -= 1
        comp = recs[k]
        if comp.tag == _SHAPE_COMPONENT:
            off = 28 if comp.level == recs[ci].level + 1 else 24
            if len(comp.data) >= off + 8:
                return struct.unpack_from("<II", comp.data, off)
        d = recs[ci].data
        return struct.unpack_from("<II", d, 16) if len(d) >= 24 else (0, 0)

    def _collect_fields(self, p: _Para, recs):
        stack: list[_Field | None] = []  # every FIELD_BEGIN, named or not, so ends pair correctly
        for t in p.toks:
            if t.kind != _X:
                continue
            if t.code == 3:
                ci = p.ext_ctrl.get(t.opos)
                name, help_text = _field_name(recs, ci, p.end) if ci is not None else (None, None)
                if not name:
                    stack.append(None)
                    continue
                f = _Field(name, p, t, help_text)
                self.fields.append(f)
                stack.append(f)
                if f"f:{name}" not in self.by_id:
                    self.by_id[f"f:{name}"] = f
                    self.order.append(("field", f))
            elif t.code == 4 and stack:
                f = stack.pop()
                if f is not None:
                    f.end = t



def _param_strings(data: bytes) -> dict[int, str]:
    """BSTR items of a CTRL_DATA parameter set (nested sets included)."""

    found: dict[int, str] = {}

    def parse_set(off: int) -> int:
        _psid, count = struct.unpack_from("<HH", data, off)
        off += 6
        for _ in range(count):
            off = parse_item(off)
        return off

    def parse_item(off: int) -> int:
        item_id, typ = struct.unpack_from("<HH", data, off)
        off += 4
        if typ == 0:
            return off
        if typ == 1:
            n = struct.unpack_from("<H", data, off)[0]
            found.setdefault(item_id, data[off + 2 : off + 2 + 2 * n].decode("utf-16-le", "replace"))
            return off + 2 + 2 * n
        if typ in (2, 3, 4, 5, 6, 7, 8, 9):
            return off + 4
        if typ == 0x8000:
            return parse_set(off)
        if typ == 0x8001:
            n, _id = struct.unpack_from("<hH", data, off)
            off += 4
            for _ in range(max(n, 0)):
                off = parse_set(off)
            return off
        raise ValueError(typ)

    try:
        parse_set(0)
    except (struct.error, ValueError):
        pass
    return found


def _field_name(recs, ci: int, stop: int) -> tuple[str | None, str | None]:
    d = recs[ci].data
    help_text = None
    if len(d) >= 11:
        n = struct.unpack_from("<H", d, 9)[0]
        cmd = d[11 : 11 + 2 * n].decode("utf-16-le", "replace")
        m = re.search(r"Direction:wstring:\d+:(.*?)(?: HelpState:|$)", cmd)
        if m and m.group(1).strip():
            help_text = m.group(1).strip()
    lvl = recs[ci].level
    j = ci + 1
    while j < stop and recs[j].level > lvl:
        if recs[j].tag == _CTRL_DATA and recs[j].level == lvl + 1:
            name = _param_strings(recs[j].data).get(0x4000)
            if name:
                return name, help_text
        j += 1
    return None, help_text


# -- inspect ---------------------------------------------------------------------------


def _is_placeholder(text: str) -> bool:
    return bool(_PLACEHOLDER.search(text))


def _cell_text(cell: _Cell) -> str:
    return "\n".join(p.display() for p in cell.lst.paras)


# -- table structure: header rows, labels, decorative cells (same rules as hwpx_patch) --------------

_INSTRUCTION = re.compile(r"작성\s*(내용|요령|방법)|해당\s*란|√|∨|체크|표시\s*\)|기재|기입")
_ROLE_LABEL = re.compile(r"^(작성|입력|기재|신청|제출)\s*(자|일|일자|부서|기관|자 정보)$")
_HEADER_WORD = re.compile(r"^(구\s*분|항\s*목|내\s*용|비\s*고|번\s*호|순\s*번|연\s*번|No\.?|세부\s*내용|작성\s*내용|분\s*류)$", re.I)
_FILL_MARK = re.compile(r"○○|〇〇|◯◯|ㅇㅇ|ᄋᄋ|OOO|ＯＯＯ|△△|xx|XX|___|＿＿")  # fill-me markers (label words like 성명 stay labels)
_NUMERIC = re.compile(r"[\d\s.,:;/\-–~()%+]+")


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()


def _instruction(s: str) -> bool:
    s = _norm(s)
    return bool(_INSTRUCTION.search(s)) and not _ROLE_LABEL.match(s)


def _label_like(s: str) -> bool:
    s = _norm(s)
    return bool(s) and len(s) <= 40 and not _FILL_MARK.search(s) and not _instruction(s) and not _NUMERIC.fullmatch(s)


def _cell_objects(c: _Cell) -> collections.Counter:
    objs: collections.Counter = collections.Counter()
    for p in c.lst.paras:
        objs.update(p.objects)
    return objs


def _analyze_table(t: _Table) -> dict[int, dict]:
    """Per cell (keyed by id()): {"label", "header", "decorative"}."""

    text = {id(c): _norm(_cell_text(c)) for c in t.cells}
    starts: dict[int, list[_Cell]] = collections.defaultdict(list)
    for c in t.cells:
        starts[c.row].append(c)
    nrows = max([t.rows] + [c.row + c.rowspan for c in t.cells]) if t.cells else 0
    ncols = max([t.cols] + [c.col + c.colspan for c in t.cells]) if t.cells else 0

    def at(r: int, col: int) -> _Cell | None:
        for c in t.cells:
            if c.row <= r < c.row + c.rowspan and c.col <= col < c.col + c.colspan:
                return c
        return None

    # leading header block: ≤3 rows, ≥1 data row below, every cell non-empty and ≤30 chars
    lead = 0
    for r in range(min(3, nrows - 1)):
        row = starts.get(r, [])
        if not row or any(not text[id(c)] or len(text[id(c)]) > 30 for c in row):
            break
        if r == 0 and ncols == 2 and not any(_HEADER_WORD.match(text[id(c)]) for c in row):
            break  # a filled "성명 | 홍길동" row is not a header
        if r >= 1:
            above = starts.get(r - 1, [])
            spans = any(c.colspan > 1 for c in above) or any(
                c.row < r < c.row + c.rowspan for k in range(r) for c in starts.get(k, [])
            )
            if not spans:
                break  # filled lists ("No|성명" then "1|홍길동") stop after the first row
        lead = r + 1
    header_rows = set(range(lead))
    for r, row in starts.items():
        if row and all(c.flags & 0x4 for c in row):
            header_rows.add(r)
    lead_texts: dict[int, set[str]] = collections.defaultdict(set)  # column -> header texts
    for r in sorted(header_rows):
        for c in starts.get(r, []):
            for col in range(c.col, c.col + c.colspan):
                lead_texts[col].add(text[id(c)])
    repeated = set()
    for r, row in starts.items():
        if r in header_rows or not row:
            continue
        equal = header_rows and all(text[id(c)] and text[id(c)] in lead_texts.get(c.col, ()) for c in row)
        words = len(row) >= 2 and all(_HEADER_WORD.match(text[id(c)]) for c in row)
        if equal or words:
            repeated.add(r)
    all_headers = header_rows | repeated

    def walk_left(c: _Cell) -> str | None:
        fallback = None
        col = c.col - 1
        while col >= 0:
            o = at(c.row, col)
            if o is None or o is c:
                col -= 1
                continue
            s = text[id(o)]
            if _label_like(s):
                return s
            if s and fallback is None and _NUMERIC.fullmatch(s):
                fallback = s
            col = o.col - 1
        return fallback

    out: dict[int, dict] = {}
    for c in t.cells:
        s = text[id(c)]
        is_header = c.row in all_headers
        label = None
        if not is_header:
            if all_headers:
                hdr = [r for r in sorted(all_headers) if r < c.row]
                block = [r for r in hdr if r in header_rows]
                rep_above = [r for r in hdr if r in repeated]
                if rep_above:  # a repeated header row redefines the columns below it
                    block = [rep_above[-1]]
                path: list[str] = []
                for r in block:
                    h = at(r, c.col)
                    hs = text[id(h)] if h is not None else ""
                    if hs and not _instruction(hs) and (not path or path[-1] != hs):
                        path.append(hs)
                first = at(c.row, 0)
                row_label = text[id(first)] if first is not None and first is not c and _label_like(text[id(first)]) else None
                parts = [x for x in [row_label or walk_left(c)] + path if x]
                parts = [x for i, x in enumerate(parts) if x not in parts[:i]]
                label = " / ".join(parts) or None
            else:
                label = walk_left(c)
                if label is None or not _label_like(label):
                    up = at(c.row - 1, c.col) if c.row > 0 else None
                    label = text[id(up)] if up is not None and _label_like(text[id(up)]) else None
        # decorative: empty, no objects / nested tables
        deco = False
        if not s and not _cell_objects(c) and not c.nested:
            band_1xn = nrows == 1 and ncols <= 3
            band_nx1 = ncols == 1 and nrows <= 3
            any_text = any(text[id(o)] for o in t.cells)
            if (band_1xn or band_nx1) and any_text:
                deco = True
            elif band_1xn and not any_text and all(o.height <= 5 / _MM for o in t.cells):
                deco = True
            elif band_nx1 and not any_text and all(o.width <= 5 / _MM for o in t.cells):
                deco = True
            elif c.width <= 3 / _MM:
                deco = True
            else:
                row = [o for o in starts.get(c.row, [])]
                singles = [o.height for o in row if o.rowspan == 1]
                if row and all(not text[id(o)] for o in row) and singles and max(singles) <= 2.5 / _MM:
                    deco = True
        out[id(c)] = {"label": label[:80] if label else None, "header": is_header, "decorative": deco}
    return out


def _field_text(f: _Field) -> str:
    if f.end is None:
        return ""
    lo, hi = f.span()
    return f.para.display(f.para.toks[lo:hi])


def _slot_common(model: _Model, para: _Para | None) -> tuple[dict | None, int | None]:
    if para is None:
        return None, None
    di = model.cont.docinfo
    return di.font(para.first_text_shape()), di.line_spacing(para.para_shape)


def _text_after_ctrl(p: _Para, rec: int) -> str:
    """Plain text following the control whose CTRL_HEADER subtree holds record `rec`."""

    ci = max((c for c in p.ctrls if c < rec), default=None)
    out: list[int] = []
    seen = False
    for t in p.toks:
        if seen:
            if t.kind == _T:
                out.append(t.units[0])
            elif t.kind != _C:
                break
        elif t.kind == _X and p.ext_ctrl.get(t.opos) == ci:
            seen = True
    return _units_to_str(out).strip() if out else ""


def _objects_suffix(objs: collections.Counter) -> str:
    return " {" + ", ".join(f"{k}×{v}" for k, v in objs.items()) + "}" if objs else ""


def _build_slots(model: _Model) -> tuple[list[dict], str]:
    slots: list[dict] = []
    lines: list[str] = []
    analysis: dict[int, dict] = {}
    for t in model.tables:
        analysis.update(_analyze_table(t))

    def table_index(t: _Table) -> int:
        return int(re.search(r"t(\d+)$", t.id).group(1))

    def add(slot: dict, objs: collections.Counter | None = None) -> None:
        if objs:
            slot["objects"] = dict(objs)
        slots.append(slot)

    for kind, obj in model.order:
        if kind == "para":
            p: _Para = obj
            if p.id is None:
                continue
            text = p.display()
            lk = p.lst.kind
            # The section's last paragraph is listed even when empty or holding only a table: it is the anchor for
            # appending at the end of a body made of tables.
            section_end = lk == "body" and p is p.lst.paras[-1]
            if lk == "body" and not text.strip() and not p.objects and not section_end:
                continue
            if lk in ("cell", "caption") and len(p.lst.paras) < 2:
                continue
            font, ls = _slot_common(model, p)
            slot = {
                "id": p.id,
                "kind": "paragraph",
                "text": text,
                "label": None,
                "table": None,
                "box": p.cell.box() if p.cell else None,
                "font": font,
                "lineSpacing": ls,
                "empty": not text.strip(),
                "placeholder": _is_placeholder(text),
            }
            if section_end:
                slot["sectionEnd"] = True
            mark = ""
            if lk == "box":
                slot["box"] = p.lst.owner.box()
                slot["boxIndex"] = p.lst.owner.index
                mark = "[box] "
            if section_end:
                mark += "[end] "
            add(slot, p.objects)
            lines.append(f"[{p.id}] {mark}{_one_line(text)}{_objects_suffix(p.objects)}")
        elif kind == "table":
            t: _Table = obj
            lines.append(f"[{t.id}] table {t.rows}x{t.cols}")
        elif kind == "caption":
            cap: _Caption = obj
            text = "\n".join(p.display() for p in cap.lst.paras)
            first = cap.lst.paras[0] if cap.lst.paras else None
            font, ls = _slot_common(model, first)
            objs: collections.Counter = collections.Counter()
            for p in cap.lst.paras:
                objs.update(p.objects)
            add(
                {
                    "id": cap.id,
                    "kind": "caption",
                    "text": text,
                    "label": None,
                    "table": {"index": table_index(cap.table), "row": None, "col": None, "rowSpan": None, "colSpan": None},
                    "box": None,
                    "font": font,
                    "lineSpacing": ls,
                    "empty": not text.strip(),
                    "placeholder": _is_placeholder(text),
                },
                objs,
            )
            lines.append(f"[{cap.id}] (caption) {_one_line(text)}{_objects_suffix(objs)}")
        elif kind == "cell":
            c: _Cell = obj
            text = _cell_text(c)
            info = analysis.get(id(c), {"label": None, "header": False, "decorative": False})
            first = c.lst.paras[0] if c.lst.paras else None
            font, ls = _slot_common(model, first)
            objs = _cell_objects(c)
            add(
                {
                    "id": c.id,
                    "kind": "cell",
                    "text": text,
                    "label": info["label"],
                    "table": {"index": table_index(c.table), "row": c.row, "col": c.col, "rowSpan": c.rowspan, "colSpan": c.colspan},
                    "box": c.box(),
                    "font": font,
                    "lineSpacing": ls,
                    "empty": not text.strip(),
                    "placeholder": _is_placeholder(text),
                    "header": info["header"],
                    "decorative": info["decorative"],
                },
                objs,
            )
            flags = (" [hdr]" if info["header"] else "") + (" [deco]" if info["decorative"] else "")
            lab = f"({info['label']}) " if info["label"] else ""
            lines.append(f"[{c.id}]{flags} {lab}{_one_line(text)}{_objects_suffix(objs)}")
        elif kind == "field":
            f: _Field = obj
            text = _field_text(f)
            font, ls = _slot_common(model, f.para)
            add(
                {
                    "id": f"f:{f.name}",
                    "kind": "field",
                    "text": text,
                    "label": f.help or f.name,
                    "table": None,
                    "box": f.para.cell.box() if f.para.cell else None,
                    "font": font,
                    "lineSpacing": ls,
                    "empty": not text.strip(),
                    "placeholder": _is_placeholder(text) or not text.strip(),
                }
            )
            lines.append(f"[f:{f.name}] {_one_line(text)}")
        elif kind == "check":
            c: _Check = obj
            text = c.caption or _text_after_ctrl(c.para, c.rec)
            p = c.para
            if p.cell is not None:
                info = analysis.get(id(p.cell), {})
                label = info.get("label") or (_norm(_cell_text(p.cell))[:80] or None)
            else:
                label = _norm(p.display())[:80] or None
            add(
                {
                    "id": c.id,
                    "kind": "check",
                    "text": text,
                    "checked": c.checked,
                    "label": label,
                    "table": None,
                    "box": p.cell.box() if p.cell else None,
                    "font": None,
                    "lineSpacing": None,
                    "empty": not c.checked,
                    "placeholder": False,
                }
            )
            lines.append(f"[{c.id}] [{'x' if c.checked else ' '}] {_one_line(text)}")
    outline = "\n".join(lines)
    if len(outline) > _OUTLINE_CAP:
        outline = outline[:_OUTLINE_CAP] + "\n…(truncated)"
    return slots, outline


def _one_line(text: str) -> str:
    s = text.replace("\n", " / ")
    return s if len(s) <= 200 else s[:200] + "…"


def inspect(path: str) -> dict:
    cont = _Container(path)
    model = _Model(cont)
    slots, outline = _build_slots(model)
    return {"format": "hwp", "fonts": cont.docinfo.fonts_used(), "slots": slots, "outline": outline}


# -- editing ---------------------------------------------------------------------------


class _Editor:
    def __init__(self, cont: _Container, model: _Model):
        self.cont = cont
        self.model = model
        self.recs = cont.sections
        # paragraphs inserted after a given paragraph (in final order)
        self.after: dict[int, list[_Para]] = {}  # id(anchor para) -> new paras
        self.new_paras: list[_Para] = []
        self.dirty_sections: set[int] = set()
        self.form_mods: dict[tuple[int, int], bytes] = {}  # (section, FORM_OBJECT record) -> new payload
        self._doc_runs_cache: collections.Counter | None = None
        self.new_char_shapes: list[bytes] = []  # CHAR_SHAPE records appended to DocInfo (red copies)
        self._red: dict[int, int] = {}  # char shape -> its red copy
        self.memos: dict[int, list[tuple[int, list[str]]]] = {}  # section -> (memo number, text lines) to append
        self._memo_next = 1 + max(
            [m for recs in cont.sections for m in _memo_numbers(recs)] or [0]
        )

    # -- token edits
    def _set_tokens(
        self, p: _Para, text: str, field: _Field | None = None, plain: bool | str = False, ctx: _Para | None = None
    ) -> tuple[int, str, str | None]:
        """Replace the character data of `p` (or of a field span) by `text`.

        Only plain characters are removed; every control stays where it was (line breaks, tabs,
        fixed blanks, hyphens, fields, tables, pictures…). Line breaks and tabs split the paragraph
        into gaps: "\\n" / "\\t" in `text` are matched in order to the next existing line break / tab,
        and the text after it goes into the gap behind that token; unmatched new separators become
        new tokens, unmatched old ones stay with an empty gap.

        Within a gap the text goes where the gap's first character was. If it starts with the full
        text of the gap's leading char-shape run(s) (longest whole-run prefix leaving ≥1 following
        run), those runs are kept as they are and the remainder takes the next run's char shape;
        otherwise it takes the first run's. That shape goes through ``_pick_style`` (`plain`; `ctx`
        ranks candidates). Returns (char shape of the first gap's new text, "plain"|"kept", note).
        """

        toks = p.toks
        lo, hi = field.span() if field is not None else (0, len(toks))
        region = toks[lo:hi]
        follow_tok = toks[hi] if hi < len(toks) else region[-1]
        plain = False if field is not None else plain
        ctx = ctx or p

        def sep_kind(t: _Tok) -> str | None:
            if t.kind == _C and t.code == 10:
                return "\n"
            if t.kind == _X and t.code == 9:
                return "\t"
            return None

        gaps: list[list[_Tok]] = [[]]
        seps: list[_Tok] = []
        for t in region:
            if sep_kind(t):
                seps.append(t)
                gaps.append([])
            else:
                gaps[-1].append(t)
        parts = re.split(r"([\n\t])", text)
        pieces, new_seps = parts[0::2], parts[1::2]
        # gap content: list of str pieces and new separator chars, per original gap
        content: list[list[str]] = [[] for _ in gaps]
        content[0].append(pieces[0])
        cur, j = 0, 0
        for i, ns in enumerate(new_seps):
            k = next((x for x in range(j, len(seps)) if sep_kind(seps[x]) == ns), None)
            if k is None:
                content[cur].extend([ns, pieces[i + 1]])
            else:
                cur, j = k + 1, k + 1
                content[cur].append(pieces[i + 1])
        tab_units = next((s.units for s in seps if sep_kind(s) == "\t"), _DEFAULT_TAB)

        out: list[_Tok] = []
        result: tuple[int, str, str | None] | None = None
        prev_shape: int | None = None
        for g, gap in enumerate(gaps):
            items = content[g]
            runs: list[tuple[str, int, list[_Tok]]] = []  # (text, shape, tokens) of same-shape character stretches
            prev: _Tok | None = None
            for t in gap:
                if t.kind == _T and runs and prev is not None and prev.kind == _T and runs[-1][1] == t.shape:
                    runs[-1][2].append(t)
                elif t.kind == _T:
                    runs.append(("", t.shape, [t]))
                prev = t
            runs = [(_units_to_str([x.units[0] for x in r[2]]), r[1], r[2]) for r in runs]
            first_text = "".join(x for x in items if x not in ("\n", "\t"))
            keep_runs = 0
            for k in range(len(runs) - 1, 0, -1):
                pre = "".join(r[0] for r in runs[:k])
                # only a real prefix: some text must follow it (a bare "인공지능" picked from a red option list is new text)
                if pre and first_text.startswith(pre) and first_text[len(pre) :].strip():
                    keep_runs = k
                    break
            kept_chars = {id(x) for r in runs[:keep_runs] for x in r[2]}
            target = runs[keep_runs] if runs else None
            if target is not None:
                base = target[1]
                insert_before = target[2][0]
            else:
                base = prev_shape if prev_shape is not None else (gap[0].shape if gap else (seps[g - 1].shape if g else follow_tok.shape))
                # no characters: before the paragraph end mark, else at the gap end
                insert_before = next((t for t in gap if t.kind == _E), None)
            shape, style, note = self._pick_style(base, plain, ctx)
            if result is None:
                result = (shape, style, note)
            prev_shape = shape
            anchor = (insert_before or (seps[g] if g < len(seps) else follow_tok)).key()
            new_toks: list[_Tok] = []
            skip_prefix = len("".join(r[0] for r in runs[:keep_runs]))
            for x in items:
                if x == "\n":
                    new_toks.append(_Tok(_C, (10,), shape, None, anchor))
                elif x == "\t":
                    new_toks.append(_Tok(_X, tab_units, shape, None, anchor))
                else:
                    if skip_prefix:
                        x, skip_prefix = x[skip_prefix:], 0
                    for u in _str_to_units(x):
                        new_toks.append(_Tok(_T, (u,), shape, None, anchor))
            placed = False
            for t in gap:
                if t is insert_before:
                    out.extend(new_toks)
                    placed = True
                if t.kind != _T or id(t) in kept_chars:
                    out.append(t)
            if not placed:
                out.extend(new_toks)
            if g < len(seps):
                out.append(seps[g])
        p.toks = toks[:lo] + out + toks[hi:]
        self._touch(p)
        return result

    def _pick_style(self, shape: int, plain: bool | str, ctx: _Para) -> tuple[int, str, str | None]:
        """Char shape for new text: the source run's, or with plain="auto" (guide style only) / True an
        existing black, upright look-alike ranked by use in the same table, nearby paragraphs, the document."""

        di = self.cont.docinfo
        if plain is False:
            return shape, "kept", None
        # "auto" acts on guide styles (italic / coloured); True on anything not already black upright plain
        if plain == "auto" and not di.is_guide_style(shape):
            return shape, "plain" if di.is_plain_style(shape) else "kept", None
        if plain is True and di.is_plain_style(shape):
            return shape, "plain", None
        cands = di.plain_candidates(shape)
        if not cands:
            return shape, "kept", "no existing black upright char shape with the same font/size/ratio/spacing; source style kept"
        table_runs = self._runs(self._table_paras(ctx))
        near_runs = self._runs(self._near_paras(ctx))
        doc_runs = self._doc_runs()
        best = min(cands, key=lambda c: (-table_runs[c[0]], -near_runs[c[0]], -doc_runs[c[0]], c[1], c[0]))
        return best[0], "plain", None

    @staticmethod
    def _runs(paras) -> collections.Counter:
        """Number of non-empty text runs per char shape."""

        cnt: collections.Counter = collections.Counter()
        for q in paras:
            prev = None
            for t in q.toks:
                cur = t.shape if t.kind == _T else None
                if cur is not None and cur != prev:
                    cnt[cur] += 1
                prev = cur
        return cnt

    def _doc_runs(self) -> collections.Counter:
        if self._doc_runs_cache is None:
            self._doc_runs_cache = self._runs(self.model.paras)
        return self._doc_runs_cache

    def _table_paras(self, ctx: _Para) -> list[_Para]:
        if ctx.cell is None:
            return []
        table = ctx.cell.table
        return [q for q in self.model.paras if q.cell is not None and q.cell.table is table]

    def _near_paras(self, ctx: _Para) -> list[_Para]:
        a = ctx
        while a.cell is not None and getattr(a.cell.table, "para", None) is not None:
            a = a.cell.table.para
        if a.lst is None or not any(a is x for x in a.lst.paras):
            return []
        k = next(i for i, x in enumerate(a.lst.paras) if x is a)
        return a.lst.paras[max(0, k - 10) : k + 11]

    def _touch(self, p: _Para, relayout: bool = True) -> None:
        """Mark `p` for regeneration; `relayout` drops its line-seg cache (text length/flow changed)."""

        p.dirty = True
        p.relayout = p.relayout or relayout
        self.dirty_sections.add(p.sec)

    # -- marks: red text for unsure content, Hancom memos for the basis of what was written
    def _red_shape(self, cs: int) -> int:
        """Id of a copy of char shape `cs` in red (added to DocInfo once per source shape)."""

        if cs not in self._red:
            di = self.cont.docinfo
            d = bytearray(di.char_shapes[cs] if 0 <= cs < len(di.char_shapes) else b"")
            if len(d) < 56:
                raise HwpFormError(f"check: char shape {cs} is too short to recolour")
            struct.pack_into("<I", d, 52, _RED)
            di.char_shapes.append(bytes(d))
            self.new_char_shapes.append(bytes(d))
            self._red[cs] = len(di.char_shapes) - 1
        return self._red[cs]

    def _mark(self, paras: list[_Para], check: bool, note: str | None) -> list[str]:
        """Colour the newly written text of `paras` red (`check`) and/or wrap them in a memo holding `note`."""

        marks = []
        paras = [q for q in paras if not q.deleted]
        if check:
            n = 0
            for q in paras:
                for t in q.toks:
                    if t.kind == _T and t.opos is None:
                        t.shape = self._red_shape(t.shape)
                        n += 1
                self._touch(q, relayout=False)
            if n:
                marks.append("red")
        lines = [ln.strip() for ln in (note or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")]
        lines = [ln for ln in lines if ln]
        if lines:
            first, last = paras[0], paras[-1]
            if any(t.kind == _X and t.code == 3 and t.units[1:3] == _MEMO_BEGIN[1:3] for t in first.toks):
                raise HwpFormError("note: this paragraph already carries a memo")
            n = self._memo_next
            self._memo_next += 1
            shape = first.toks[0].shape if first.toks else 0
            first.toks.insert(0, _Tok(_X, _MEMO_BEGIN, shape, None, None))
            end = _MEMO_END[:5] + (n,) + _MEMO_END[6:]
            last.toks.insert(len(last.toks) - 1, _Tok(_X, end, last.toks[-1].shape, None, None))
            first.front_ctrls = [_Rec(_CTRL_HEADER, first.level + 1, _memo_ctrl(n))]
            self.memos.setdefault(first.sec, []).append((n, lines))
            for q in (first, last):
                self._touch(q)
            marks.append("memo")
        return marks

    def _memo_records(self, s: int) -> list[_Rec]:
        """MEMO_LIST groups for the memos added to section `s` (they trail the body, after any existing memos)."""

        di = self.cont.docinfo
        style = next((k for k, st in enumerate(di.styles) if st[0] == "메모"), 0)
        _name, ps, cs = di.styles[style] if style < len(di.styles) else ("", 0, 0)
        out: list[_Rec] = []
        for n, lines in self.memos.get(s, []):
            out.append(_Rec(_MEMO_LIST, 1, struct.pack("<I", n)))
            out.append(_Rec(_LIST_HEADER, 1, struct.pack("<H", len(lines)) + bytes(14)))
            for k, ln in enumerate(lines):
                units = _str_to_units(ln) + (13,)
                nch = len(units) | (_LAST_BIT if k == len(lines) - 1 else 0)
                hdr = struct.pack("<IIHBBHHHIH", nch, 0, ps, style, 0, 1, 0, 0, 0, 0)
                out.append(_Rec(_PARA_HEADER, 1, hdr))
                out.append(_Rec(_PARA_TEXT, 2, struct.pack(f"<{len(units)}H", *units)))
                out.append(_Rec(_PARA_CHAR_SHAPE, 2, struct.pack("<II", 0, cs)))
        return out

    def _clone(
        self, src: _Para, text: str, level: int, plain: bool | str = False, ctx: _Para | None = None, shape: int | None = None
    ) -> _Para:
        """New paragraph after the model of `src`; its text takes `shape` (default: src's first run) via `plain`."""

        q = _Para.__new__(_Para)
        q.__dict__.update({k: getattr(src, k) for k in ("sec", "mask", "para_shape")})
        hdr = bytearray(src.hdr)
        hdr[11] = 0  # no page/column/section break before a cloned paragraph
        q.hdr = bytes(hdr)
        q.level = level
        q.idx = q.end = None
        q.new = True
        q.deleted = False
        q.dirty = True
        q.relayout = True
        q.lineseg = None
        q.id = None
        q.cell = None
        q.parent = None
        q.objects = collections.Counter()
        q.lst = None
        q.ranges = []
        q.ctrls = []
        q.ext_ctrl = {}
        q.text_rec = q.cs_rec = q.ls_rec = q.rt_rec = None
        q.nchars_raw = 0
        q.toks = [_Tok(_E, (13,), src.first_text_shape() if shape is None else shape, None, 0)]
        q.style_pick = self._set_tokens(q, text, plain=plain, ctx=ctx or src)
        q.toks[-1].shape = q.style_pick[0]  # the paragraph end mark follows the text's shape
        return q

    def _insert_after(self, anchor: _Para, paras: list[_Para]) -> None:
        lst = anchor.lst
        chain = [q for q in self.after.get(id(anchor), []) if any(q is x for x in lst.paras)]
        self.after[id(anchor)] = chain
        pos = next(i for i, x in enumerate(lst.paras) if x is (chain[-1] if chain else anchor)) + 1
        for k, q in enumerate(paras):
            q.lst = lst
            q.cell = anchor.cell
            q.parent = anchor.parent
            q.sec = anchor.sec
            lst.paras.insert(pos + k, q)
        chain.extend(paras)
        lst.changed = True
        self.new_paras.extend(paras)
        self.dirty_sections.add(anchor.sec)

    def _delete(self, p: _Para) -> None:
        lst = p.lst
        if len([q for q in lst.paras if not q.deleted]) <= 1:
            raise HwpFormError("cannot delete the only paragraph of its list (cell/section)")
        if p.has_ext((b"secd", b"cold"), self.recs[p.sec]):
            raise HwpFormError("paragraph holds the section/column definition; it cannot be deleted")
        p.deleted = True
        lst.paras.remove(p)
        lst.changed = True
        self.dirty_sections.add(p.sec)

    # -- ops
    def resolve(self, ident: str):
        """Object for an original id; refused when it (or a paragraph holding it) was removed by an earlier edit."""

        obj = self.model.by_id.get(ident)
        if obj is None:
            raise HwpFormError(f"unknown id {ident!r}")
        if isinstance(obj, _Para):
            p = obj
        elif isinstance(obj, (_Cell, _Caption)):
            p = obj.table.para
        else:  # table, field, check box
            p = getattr(obj, "para", None)
        while p is not None:
            if p.deleted:
                raise HwpFormError(f"{ident} was removed by an earlier edit")
            p = p.parent
        return obj

    def op_set(self, ident: str, text: str, plain: bool | str = "auto", check: bool = False, note: str | None = None) -> dict:
        applied, written = self._set(ident, text, plain)
        return self._marked(applied, written, check, note)

    def _marked(self, applied: dict, written: list[_Para], check: bool, note: str | None) -> dict:
        marks = self._mark(written, check, note) if check or note else []
        if marks:
            applied["marks"] = marks
        return applied

    def _set(self, ident: str, text: str, plain: bool | str) -> tuple[dict, list[_Para]]:
        obj = self.resolve(ident)
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        lines = text.split("\n")
        if isinstance(obj, _Table):
            raise HwpFormError(f"{ident} is a table; set a cell (e.g. {ident}.r0.c0)")
        if isinstance(obj, _Field):
            fields = [f for f in self.model.fields if f.name == obj.name]
            for f in fields:
                if f.end is None:
                    raise HwpFormError(f"field {obj.name!r} spans several paragraphs; not supported")
                if f.para.deleted:
                    raise HwpFormError(f"field {obj.name!r} is in a deleted paragraph")
            for f in fields:
                st = self._set_tokens(f.para, text, f)
            return self._styled(self._applied(ident, "set", lines, obj.para, obj.para.cell), st), [f.para for f in fields[:1]]
        if isinstance(obj, (_Cell, _Caption)):
            paras = [q for q in obj.lst.paras if not q.deleted]
            # The new text takes the style of the cell's first written paragraph, not of a blank spacer line above it
            # (forms often open a cell with a tiny empty paragraph for padding).
            first = next((q for q in paras if q.display().strip()), paras[0])
            self._refuse_checks(ident, paras)
            head, rest = self._split_lines(first, lines)
            st = self._set_tokens(first, head, plain=plain)
            for q in paras:
                if q is first:
                    continue
                if q.has_ext(None):
                    # keep images/tables/fields of other paragraphs; only their text goes
                    self._set_tokens(q, "")
                else:
                    self._delete(q)
            clones = [self._clone(first, ln, first.level, plain, first, st[0]) for ln in rest]
            if clones:
                self._insert_after(first, clones)
            return self._styled(self._applied(ident, "set", lines, first, obj if isinstance(obj, _Cell) else None), st), [first, *clones]
        p: _Para = obj
        if p.deleted:
            raise HwpFormError(f"{ident} was deleted by an earlier edit")
        self._refuse_checks(ident, [p])
        head, rest = self._split_lines(p, lines)
        st = self._set_tokens(p, head, plain=plain)
        clones = [self._clone(p, ln, p.level, plain, p, st[0]) for ln in rest]
        if clones:
            self._insert_after(p, clones)
        return self._styled(self._applied(ident, "set", lines, p, p.cell), st), [p, *clones]

    def _refuse_checks(self, ident: str, paras: list[_Para]) -> None:
        """`set` would leave form check buttons without their surrounding text: refuse (same rule as hwpx)."""

        n = sum(1 for c in self.model.checks if any(c.para is q for q in paras))
        if n:
            raise HwpFormError(
                f"{ident} contains {n} check button(s); set would orphan them. Use op 'check' (x:… ids or option=) "
                "for the boxes, and 'replace' or the ids of its text-only paragraphs for the text"
            )

    @staticmethod
    def _split_lines(p: _Para, lines: list[str]) -> tuple[str, list[str]]:
        """The first (line breaks + 1) lines fill `p` (mapped onto its line breaks); the rest become clones."""

        n = sum(1 for t in p.toks if t.kind == _C and t.code == 10) + 1
        return "\n".join(lines[:n]), lines[n:]

    def _styled(self, applied: dict, st: tuple[int, str, str | None]) -> dict:
        shape, style, note = st
        applied["style"] = style
        applied["charStyleId"] = shape
        applied["font"] = self.cont.docinfo.font(shape)  # the new text's run, not a kept bullet prefix
        if note:
            applied["notes"] = [note]
        return applied

    def op_insert_after(
        self, ident: str, text: str, like: str | None, plain: bool | str = "auto", check: bool = False, note: str | None = None
    ) -> dict:
        obj = self.resolve(ident)
        if isinstance(obj, (_Cell, _Caption)):
            obj = [q for q in obj.lst.paras if not q.deleted][-1]
        if not isinstance(obj, _Para):
            raise HwpFormError(f"{ident} is not a paragraph")
        if obj.deleted:
            raise HwpFormError(f"{ident} was deleted by an earlier edit")
        src = obj
        if like:
            src = self.resolve(like)
            if isinstance(src, (_Cell, _Caption)):
                src = src.lst.paras[0]
            if not isinstance(src, _Para):
                raise HwpFormError(f"like={like} is not a paragraph")
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        lines = text.split("\n")
        clones = [self._clone(src, ln, obj.level, plain, obj) for ln in lines]
        self._insert_after(obj, clones)
        applied = self._styled(self._applied(ident, "insert_after", lines, clones[0], obj.cell), clones[0].style_pick)
        return self._marked(applied, clones, check, note)

    def op_delete(self, ident: str) -> dict:
        obj = self.resolve(ident)
        if not isinstance(obj, _Para):
            raise HwpFormError(f"{ident} is not a paragraph")
        if obj.deleted:
            raise HwpFormError(f"{ident} already deleted")
        self._delete(obj)
        return {"id": ident, "op": "delete", "lines": [], "font": None, "box": None, "lineSpacing": None}

    def op_replace(self, find: str, repl: str) -> dict:
        if not find:
            raise HwpFormError("replace: empty find string")
        if "\n" in find or "\n" in repl:
            raise HwpFormError("replace: find/replace must be single-line")
        count = 0
        fu = _str_to_units(find)
        for p in list(self.model.paras) + self.new_paras:
            if p.deleted:
                continue
            count += self._replace_in(p, fu, repl)
        if not count:
            raise HwpFormError(f"replace: {find!r} not found")
        return {"op": "replace", "id": None, "lines": [repl], "count": count, "font": None, "box": None, "lineSpacing": None}

    def _replace_in(self, p: _Para, fu: tuple[int, ...], repl: str) -> int:
        n = 0
        i = 0
        toks = p.toks
        out: list[_Tok] = []
        L = len(fu)
        while i < len(toks):
            t = toks[i]
            if t.kind == _T and i + L <= len(toks):
                window = toks[i : i + L]
                # A match may span character shapes (e.g. a label partly in another style); it takes the first one's.
                if all(w.kind == _T for w in window) and tuple(w.units[0] for w in window) == fu:
                    anchor = t.key()
                    for u in _str_to_units(repl):
                        out.append(_Tok(_T, (u,), t.shape, None, anchor))
                    i += L
                    n += 1
                    continue
            out.append(t)
            i += 1
        if n:
            p.toks = out
            self._touch(p)
        return n

    def _target_paras(self, ident: str, op: str) -> list[_Para]:
        obj = self.resolve(ident)
        if isinstance(obj, (_Cell, _Caption)):
            return [q for q in obj.lst.paras if not q.deleted]
        if isinstance(obj, _Para):
            return [obj]
        raise HwpFormError(f"{op} needs a cell or paragraph id, got {ident}")

    def op_tick(self, ident: str, option: str, value: bool = True) -> dict:
        """The □/☐ right before `option` becomes ■ (value false: ■/☑/☒ back to □); same length, layout kept."""

        paras = self._target_paras(ident, "tick")
        option = option.strip()
        if not option:
            raise HwpFormError("tick needs 'option' (the text right after the box)")
        pat = re.compile(r"([□☐■☑☒])[ \t\u00a0\u3000]*" + re.escape(option))
        want_from, new = ("□☐", "■") if value else ("■☑☒", "□")
        hits: list[tuple[_Para, _Tok]] = []
        done = 0
        for q in paras:
            # one char per token: text as-is, blanks/tabs as space, other controls break a match
            chars = []
            for t in q.toks:
                if t.kind == _T:
                    chars.append(chr(t.units[0]) if not 0xD800 <= t.units[0] <= 0xDFFF else "\x00")
                elif (t.kind == _C and t.code in (30, 31)) or (t.kind == _X and t.code == 9):
                    chars.append(" ")
                else:
                    chars.append("\x00")
            for m in pat.finditer("".join(chars)):
                if m.group(1) in want_from:
                    hits.append((q, q.toks[m.start(1)]))
                else:
                    done += 1
        if len(hits) > 1:
            raise HwpFormError(f"tick: {len(hits)} boxes before {option!r} in {ident}; ambiguous")
        base = {"option": option, "checked": value}
        if not hits:
            if done:
                note = "already ticked" if value else "already empty"
                return {**self._applied(ident, "tick", [option], paras[0], paras[0].cell), **base, "count": 0, "note": note}
            raise HwpFormError(f"tick: no {'□/☐' if value else '■'} right before {option!r} in {ident}")
        q, tok = hits[0]
        tok.units = (ord(new),)
        self._touch(q, relayout=False)
        return {**self._applied(ident, "tick", [f"{new} {option}"], q, q.cell), **base, "count": 1}

    def op_check(self, ident: str, value: bool, option: str | None = None) -> dict:
        """Form check box / radio button by x: id, or by caption (`option`) inside a cell/paragraph."""

        if ident.startswith("x:"):
            obj = self.resolve(ident)
            if not isinstance(obj, _Check):
                raise HwpFormError(f"{ident} is not a form check box")
        else:
            if not option:
                raise HwpFormError("check on a cell/paragraph id needs 'option' (the caption of the box)")
            paras = self._target_paras(ident, "check")
            want = " ".join(str(option).split())
            cands = [(c, " ".join((c.caption or _text_after_ctrl(c.para, c.rec)).split())) for c in self.model.checks
                     if any(c.para is q for q in paras)]
            hits = [c for c, cap in cands if cap == want] or [c for c, cap in cands if want in cap]
            if len(hits) != 1:
                found = ", ".join(repr(cap) for _c, cap in cands) or "none"
                raise HwpFormError(f"option {want!r} matches {len(hits)} check buttons in {ident} (captions: {found})")
            obj = hits[0]
        targets = [(obj, value)]
        if obj.typ == b"+rbt" and value and obj.group:
            targets += [(c, False) for c in self.model.checks if c is not obj and c.typ == b"+rbt" and c.group == obj.group]
        for c, v in targets:
            key = (c.sec, c.rec)
            data = self.form_mods.get(key, self.cont.sections[c.sec][c.rec].data)
            self.form_mods[key] = _form_set_value(data, 1 if v else 0)
            c.checked = v
            self.dirty_sections.add(c.sec)
        return {
            "id": ident, "op": "check", "lines": [], "option": obj.caption or _text_after_ctrl(obj.para, obj.rec),
            "checked": bool(value), "font": None, "box": obj.para.cell.box() if obj.para.cell else None, "lineSpacing": None,
        }

    def _applied(self, ident, op, lines, para: _Para | None, cell: _Cell | None) -> dict:
        di = self.cont.docinfo
        return {
            "id": ident,
            "op": op,
            "lines": lines,
            "font": di.font(para.first_text_shape()) if para else None,
            "box": cell.box() if cell else None,
            "lineSpacing": di.line_spacing(para.para_shape) if para else None,
        }

    # -- serialization
    def _para_records(self, p: _Para, last: bool) -> list[_Rec]:
        units: list[int] = []
        runs: list[tuple[int, int]] = []
        pos_of: list[tuple[int, int, object]] = []  # (newpos, len, key)
        mask = 0
        for t in p.toks:
            if not runs or runs[-1][1] != t.shape:
                runs.append((len(units), t.shape))
            pos_of.append((len(units), len(t.units), t.key()))
            if t.kind != _T and t.code != 13:
                mask |= 1 << t.code
            units.extend(t.units)
        if not units or units[-1] != 13:
            raise HwpFormError("internal: paragraph lost its end mark")
        nch = len(units) | (_LAST_BIT if last else 0)
        # range tags remapped through token keys
        ranges = []
        for s, e, tag in p.ranges:
            ns = min((np for np, ln, k in pos_of if k is not None and k >= s), default=len(units))
            ne = max((np + ln for np, ln, k in pos_of if k is not None and k < e), default=0)
            if ne > ns:
                ranges.append((ns, ne, tag))
        # layout cache dropped: no PARA_LINE_SEG, line-seg count 0 (see module docstring)
        hdr = bytearray(p.hdr)
        struct.pack_into("<II", hdr, 0, nch, mask)
        lineseg = p.lineseg if (p.lineseg and not p.relayout) else b""  # same-length edits keep the layout cache
        struct.pack_into("<HHH", hdr, 12, len(runs), len(ranges), len(lineseg) // 36)
        lvl = p.level + 1
        out = [_Rec(_PARA_HEADER, p.level, bytes(hdr))]
        if len(units) > 1:
            out.append(_Rec(_PARA_TEXT, lvl, struct.pack(f"<{len(units)}H", *units)))
        out.append(_Rec(_PARA_CHAR_SHAPE, lvl, b"".join(struct.pack("<II", a, b) for a, b in runs)))
        if lineseg:
            out.append(_Rec(_PARA_LINE_SEG, lvl, lineseg))
        if ranges:
            out.append(_Rec(_PARA_RANGE_TAG, lvl, b"".join(struct.pack("<III", *r) for r in ranges)))
        # controls added in front of the paragraph's text (a memo field begin) precede its existing ones
        out.extend(getattr(p, "front_ctrls", ()))
        return out

    def build_section(self, s: int) -> tuple[list[_Rec], set[int], int]:
        """New records of section `s`, the original record indexes that changed, and the count of new records."""

        recs = self.recs[s]
        mods: dict[int, list[_Rec]] = {}
        skip: set[int] = set()  # original basic records of regenerated paragraphs
        gone: set[int] = set()  # records of deleted paragraph groups (nested content included)
        touched: set[int] = set()
        for (fs, j), data in self.form_mods.items():
            if fs == s and data != recs[j].data:
                mods[j] = [_Rec(recs[j].tag, recs[j].level, data)]
                touched.add(j)
        insert_after: dict[int, list[tuple[int, list[_Rec]]]] = {}
        last_flags: dict[int, bool] = {}  # id(para) -> is last in its list
        for lst in self.model.lists:
            if lst.sec != s:
                continue
            for k, q in enumerate(lst.paras):
                last_flags[id(q)] = k == len(lst.paras) - 1
            if lst.changed and lst.lh is not None:
                d = bytearray(recs[lst.lh].data)
                struct.pack_into("<H", d, 0, len(lst.paras))
                if bytes(d) != recs[lst.lh].data:
                    mods[lst.lh] = [_Rec(_LIST_HEADER, recs[lst.lh].level, bytes(d))]
                    touched.add(lst.lh)
        for p in self.model.paras:
            if p.sec != s:
                continue
            if p.deleted:
                gone.update(range(p.idx, p.end))
                continue
            last = last_flags.get(id(p), bool(p.nchars_raw & _LAST_BIT))
            if p.dirty:
                mods[p.idx] = self._para_records(p, last)
                touched.add(p.idx)
                for j in (p.text_rec, p.cs_rec, p.ls_rec, p.rt_rec):
                    if j is not None:
                        skip.add(j)
                        touched.add(j)
            elif last != bool(p.nchars_raw & _LAST_BIT):
                hdr = bytearray(p.hdr)
                struct.pack_into("<I", hdr, 0, (p.nchars_raw & ~_LAST_BIT) | (_LAST_BIT if last else 0))
                mods[p.idx] = [_Rec(_PARA_HEADER, p.level, bytes(hdr))]
                touched.add(p.idx)
        # inserted paragraphs, attached after the last record of the paragraph they follow
        for lst in self.model.lists:
            if lst.sec != s or not lst.changed:
                continue
            prev_orig: _Para | None = None
            pending: list[_Para] = []
            groups: list[tuple[_Para | None, list[_Para]]] = []
            for q in lst.paras:
                if q.new:
                    pending.append(q)
                else:
                    if pending:
                        groups.append((prev_orig, pending))
                        pending = []
                    prev_orig = q
            if pending:
                groups.append((prev_orig, pending))
            for anchor, news in groups:
                if anchor is None:
                    raise HwpFormError("internal: inserted paragraphs without an anchor")
                recs_new: list[_Rec] = []
                for q in news:
                    recs_new.extend(self._para_records(q, last_flags[id(q)]))
                insert_after.setdefault(anchor.end - 1, []).append((anchor.level, recs_new))
        out: list[_Rec] = []
        emitted = 0
        for j, r in enumerate(recs):
            if j in gone:
                continue
            if j in mods:
                out.extend(mods[j])
                emitted += len(mods[j])
            elif j not in skip:
                out.append(r)
            if j in insert_after:
                for _lvl, group in sorted(insert_after[j], key=lambda x: -x[0]):
                    out.extend(group)
                    emitted += len(group)
        memos = self._memo_records(s)
        out.extend(memos)
        emitted += len(memos)
        touched |= gone
        return out, touched, emitted


# -- PrvText --------------------------------------------------------------------------


def _preview(recs_by_sec: list[list[_Rec]]) -> str:
    """Approximate PrvText rendering: paragraphs end with CRLF, table rows as <cell><cell>CRLF.

    Hancom's own preview follows its layout (it merges some empty lines and wraps rows), so this
    rendering is only used to diff before/after and patch the stored preview (``_new_prvtext``).
    """

    parts: list[str] = []
    for recs in recs_by_sec:
        _preview_list(recs, 0, len(recs), 0, parts)
    return "".join(parts)


def _preview_para_text(recs, j: int, end: int) -> tuple[str, list[int]]:
    lvl = recs[j].level + 1
    text = ""
    ctrls = []
    for k in range(j + 1, end):
        r = recs[k]
        if r.level != lvl:
            continue
        if r.tag == _PARA_TEXT and not text:
            units: list[int] = []
            for t in _tokenize(struct.unpack(f"<{len(r.data) // 2}H", r.data)):
                if t.kind == _T:
                    units.append(t.units[0])
                elif t.kind == _X and t.code == 9:
                    units.append(9)
            text = _units_to_str(units) if units else ""
        elif r.tag == _CTRL_HEADER:
            ctrls.append(k)
    return text, ctrls


def _preview_list(recs, i: int, stop: int, level: int, parts: list[str], count: int | None = None, in_cell=False) -> int:
    n = 0
    while i < stop and (count is None or n < count):
        r = recs[i]
        if r.level < level or r.tag != _PARA_HEADER or r.level != level:
            break
        j = i + 1
        while j < stop and recs[j].level > level:
            j += 1
        text, ctrls = _preview_para_text(recs, i, j)
        for ci in ctrls:
            if recs[ci].data[:4][::-1] == b"tbl ":
                cend = ci + 1
                while cend < j and recs[cend].level > recs[ci].level:
                    cend += 1
                _preview_table(recs, ci, cend, parts)
        if in_cell:
            parts.append(text)
        else:
            parts.append(text + "\r\n")
        n += 1
        i = j
    return i


def _preview_table(recs, ci: int, cend: int, parts: list[str]) -> None:
    lvl = recs[ci].level + 1
    j = ci + 1
    row = None
    while j < cend:
        r = recs[j]
        if r.level == lvl and r.tag == _LIST_HEADER:
            crow = struct.unpack_from("<H", r.data, 10)[0]
            if row is not None and crow != row:
                parts.append("\r\n")
            row = crow
            parts.append("<")
            count = struct.unpack_from("<H", r.data, 0)[0]
            j = _preview_list(recs, j + 1, cend, lvl, parts, count, in_cell=True)
            parts.append(">")
        else:
            j += 1
    if row is not None:
        parts.append("\r\n")


_PIECE = re.compile(r"\r\n|<|>|\r|\n|[^<>\r\n]+")
_PRV_CAP = 1023  # Hancom stores at most ~1023 UTF-16 units of preview text


def _new_prvtext(old: bytes, before: str, after: str) -> tuple[bytes, str]:
    """Patch the stored preview with the edits seen between two renderings of the document.

    Renderings and the stored text are split into pieces (cell brackets, line ends, text runs);
    the before-rendering is aligned to the stored pieces, and every changed piece range is
    replaced in the stored text where the alignment is exact. Pieces past Hancom's truncation
    point have no counterpart and are left out, like Hancom does.
    """

    old_text = old.decode("utf-16-le", "replace")
    p_old, p_b, p_a = _PIECE.findall(old_text), _PIECE.findall(before), _PIECE.findall(after)
    to_old: dict[int, int] = {}
    for blk in SequenceMatcher(None, p_b, p_old, autojunk=False).get_matching_blocks():
        for k in range(blk.size):
            to_old[blk.a + k] = blk.b + k
    edits: list[tuple[int, int, list[str]]] = []
    skipped = 0
    for tag, a0, a1, b0, b1 in SequenceMatcher(None, p_b, p_a, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        if a1 > a0:
            # the replaced range must map contiguously, or be bounded by mapped neighbours
            if a0 - 1 in to_old and a1 in to_old and 0 <= to_old[a1] - to_old[a0 - 1] - 1 <= a1 - a0 + 2:
                lo, hi = to_old[a0 - 1] + 1, to_old[a1]
            elif all(k in to_old for k in range(a0, a1)) and to_old[a1 - 1] - to_old[a0] == a1 - a0 - 1:
                lo, hi = to_old[a0], to_old[a1 - 1] + 1
            else:
                skipped += 1
                continue
        elif a0 - 1 in to_old:
            lo = hi = to_old[a0 - 1] + 1
        elif a0 in to_old:
            lo = hi = to_old[a0]
        else:
            skipped += 1
            continue
        edits.append((lo, hi, p_a[b0:b1]))
    pieces = list(p_old)
    for lo, hi, rep in sorted(edits, key=lambda e: (e[0], e[1]), reverse=True):
        pieces[lo:hi] = rep
    text = "".join(pieces)[: max(_PRV_CAP, len(old_text))]
    how = f"patched ({len(edits)} changed ranges applied, {skipped} outside the stored preview)"
    return text.encode("utf-16-le", "surrogatepass"), how


# -- verification ------------------------------------------------------------------------


def _pyhwp_read(path: str, nsections: int) -> tuple[list[str], int]:
    """Paragraph texts of `path` and its paragraph count, as read by pyhwp (independent reader)."""

    from hwp5.binmodel import Hwp5File

    h = Hwp5File(path)
    texts: list[str] = []
    paras = 0
    try:
        for k in range(nsections):
            cur: list[str] | None = None
            for m in h.bodytext.section(k).models():
                name = m["type"].__name__
                if name == "Paragraph":
                    paras += 1
                    if cur is not None:
                        texts.append("".join(cur))
                    cur = []
                elif name == "ParaText" and cur is not None:
                    for _rng, chunk in m["content"]["chunks"]:
                        if isinstance(chunk, str):
                            cur.append(chunk)
                        elif isinstance(chunk, dict) and chunk.get("code") == 9:
                            cur.append("\t")
            if cur is not None:
                texts.append("".join(cur))
    finally:
        try:
            h.close()
        except Exception:
            pass
    return texts, paras


def _docinfo_with(recs: list[_Rec], shapes: list[bytes]) -> list[_Rec]:
    """DocInfo records with `shapes` appended after the last CHAR_SHAPE and the char shape count in ID_MAPPINGS raised."""

    last = max(j for j, r in enumerate(recs) if r.tag == _TAG_CHAR_SHAPE)
    out = []
    for j, r in enumerate(recs):
        if r.tag == _TAG_ID_MAPPINGS:
            d = bytearray(r.data)
            # counts: binary data, 7 face-name languages, border fills, char shapes (index 9), ...
            struct.pack_into("<i", d, 36, struct.unpack_from("<i", d, 36)[0] + len(shapes))
            r = _Rec(r.tag, r.level, bytes(d))
        out.append(r)
        if j == last:
            out.extend(_Rec(_TAG_CHAR_SHAPE, r.level, s) for s in shapes)
    return out


def _untouched_preserved(orig: list[_Rec], out: list[_Rec], touched: set[int], emitted: int) -> bool:
    """Original records outside `touched` appear in `out` in order and byte-identical, and nothing else was added.

    `out` is re-parsed from the written stream, so header encodings are compared too.
    """

    keep = [orig[j].raw for j in range(len(orig)) if j not in touched]
    if len(out) != len(keep) + emitted:
        return False
    k = 0
    for r in out:
        if k < len(keep) and r.raw == keep[k]:
            k += 1
    return k == len(keep)


# -- fill ----------------------------------------------------------------------------------


def _as_bool(v) -> bool:
    """Same reading as hwpx_patch: "false", "0", "no", "off", "unchecked" and "" are false; any other string is true."""

    if isinstance(v, str):
        return v.strip().lower() not in ("false", "0", "no", "off", "unchecked", "")
    return bool(v)


def _plain_flag(edit: dict) -> bool | str:
    v = edit.get("plain", "auto")
    if v is None or v == "auto":
        return "auto"
    if isinstance(v, bool):
        return v
    if isinstance(v, str) and v.lower() in ("true", "false"):
        return v.lower() == "true"
    raise HwpFormError(f"plain must be true, false or \"auto\", got {v!r}")


def fill(path: str, out: str, edits: list[dict]) -> dict:
    verify = {"reopened": False, "textsFound": False, "untouchedIdentical": False, "notes": []}
    result = {"ok": False, "applied": [], "failed": [], "verify": verify}
    notes = verify["notes"]
    try:
        cont = _Container(path)
        model = _Model(cont)
    except HwpFormError as exc:
        result["failed"].append({"edit": None, "error": str(exc)})
        return result
    if os.path.abspath(out) == os.path.abspath(path):
        result["failed"].append({"edit": None, "error": "out must differ from path (the source is never modified)"})
        return result
    ed = _Editor(cont, model)
    for e in edits:
        try:
            op = e.get("op")
            if op == "set":
                result["applied"].append(
                    ed.op_set(str(e["id"]), str(e.get("text", "")), _plain_flag(e), _as_bool(e.get("check", False)), e.get("note"))
                )
            elif op == "insert_after":
                result["applied"].append(
                    ed.op_insert_after(
                        str(e["id"]), str(e.get("text", "")), e.get("like"), _plain_flag(e), _as_bool(e.get("check", False)), e.get("note")
                    )
                )
            elif op == "delete":
                result["applied"].append(ed.op_delete(str(e["id"])))
            elif op == "tick":
                result["applied"].append(ed.op_tick(str(e["id"]), str(e.get("option") or ""), _as_bool(e.get("value", True))))
            elif op == "check":
                result["applied"].append(ed.op_check(str(e["id"]), _as_bool(e.get("value", True)), e.get("option")))
            elif op == "replace":
                result["applied"].append(ed.op_replace(str(e.get("find", "")), str(e.get("replace", ""))))
            else:
                raise HwpFormError(f"unknown op {op!r}")
        except (HwpFormError, KeyError) as exc:
            result["failed"].append({"edit": e, "error": str(exc) or type(exc).__name__})
    if result["failed"]:
        return result

    replaced: dict[str, bytes] = {}
    new_secs: list[list[_Rec]] = []
    built: dict[int, tuple[set[int], int]] = {}
    for s, recs in enumerate(cont.sections):
        if s not in ed.dirty_sections:
            new_secs.append(recs)
            continue
        new, touched, emitted = ed.build_section(s)
        built[s] = (touched, emitted)
        new_secs.append(new)
        replaced[cont.section_paths[s]] = cont.encode_stream(b"".join(r.encode() for r in new))
    if ed.new_char_shapes:
        replaced["DocInfo"] = cont.encode_stream(b"".join(r.encode() for r in _docinfo_with(cont.docinfo_recs, ed.new_char_shapes)))
    if cont.cf.has_stream("PrvText") and replaced:
        old = cont.cf.read("PrvText")
        replaced["PrvText"], how = _new_prvtext(old, _preview(cont.sections), _preview(new_secs))
        notes.append(f"PrvText {how}")

    out_dir = os.path.dirname(os.path.abspath(out))
    fd, tmp = tempfile.mkstemp(suffix=".hwp", dir=out_dir)
    os.close(fd)
    try:
        cont.write(tmp, replaced)
        untouched_ok = True
        with open(tmp, "rb") as fh:
            check = CompoundFile(fh.read())
        src_paths = cont.cf.stream_paths()
        if check.stream_paths() != src_paths:
            untouched_ok = False
            notes.append("stream list differs from the source")
        same = 0
        for sp in src_paths:
            if sp in replaced:
                continue
            if check.read(sp) == cont.cf.read(sp):
                same += 1
            else:
                untouched_ok = False
                notes.append(f"stream {sp} changed unexpectedly")
        compared = 0
        gone = {(p.sec, j) for p in model.paras if p.deleted for j in range(p.idx, p.end)}
        checks_ok = True
        for s, (touched, emitted) in built.items():
            sp = cont.section_paths[s]
            data = check.read(sp)
            raw = zlib.decompress(data, -15) if cont.compressed else data
            reread = _parse_records(raw, sp)
            if not _untouched_preserved(cont.sections[s], reread, touched, emitted):
                untouched_ok = False
                notes.append(f"{sp}: records outside the edited paragraphs are not all identical")
            compared += len(cont.sections[s]) - len(touched)
            if ed.form_mods:
                # form objects keep their order; compare each one's Value with the requested state
                want = [c.checked for c in model.checks if c.sec == s and (s, c.rec) not in gone]
                got = []
                for r in reread:
                    fp_ = _form_props(r.data) if r.tag == _FORM_OBJECT else None
                    if fp_ and fp_[0] in (b"+cbt", b"+rbt"):
                        m = re.search(r"\bValue:int:(-?\d+)", fp_[1])
                        got.append(bool(m and int(m.group(1)) == 1))
                if got != want:
                    checks_ok = False
        if ed.form_mods:
            notes.append(f"check boxes re-read from the output: {'match' if checks_ok else 'MISMATCH'}")
        notes.append(
            f"{same}/{len(src_paths) - len(replaced)} unedited streams byte-identical; "
            f"{compared} records outside edited paragraphs byte-identical and in order (re-parsed from the output)"
        )
        expected_paras = (
            sum(1 for recs in cont.sections for r in recs if r.tag == _PARA_HEADER)
            - sum(1 for s, j in gone if cont.sections[s][j].tag == _PARA_HEADER)
            + len([q for q in ed.new_paras if not q.deleted and (q.lst.lh is None or (q.sec, q.lst.lh) not in gone)])
            + sum(len(lines) for memos in ed.memos.values() for _n, lines in memos)
        )
        try:
            texts, nparas = _pyhwp_read(tmp, len(cont.section_paths))
            verify["reopened"] = True
            notes.append(f"pyhwp re-read {nparas} paragraphs (expected {expected_paras})")
            if nparas != expected_paras:
                untouched_ok = False
        except Exception as exc:  # independent reader failed
            texts = []
            notes.append(f"pyhwp failed to read the output: {type(exc).__name__}: {exc}")
        # every edited / inserted paragraph must be read back by pyhwp with exactly its final text
        expected = [
            _plain(q.toks)
            for q in list(model.paras) + ed.new_paras
            if q.dirty and not q.deleted and (q.new or (q.sec, q.idx) not in gone)
            and (q.lst.lh is None or (q.sec, q.lst.lh) not in gone)
        ]
        pool = collections.Counter(texts)
        missing = []
        for t in expected:
            if pool[t] > 0:
                pool[t] -= 1
            else:
                missing.append(t)
        notes.append(f"{len(expected) - len(missing)}/{len(expected)} edited paragraphs read back by pyhwp with the exact text")
        if missing:
            notes.append("not found by pyhwp: " + "; ".join(repr(m[:40]) for m in missing[:5]))
        verify["textsFound"] = verify["reopened"] and not missing and checks_ok
        verify["untouchedIdentical"] = untouched_ok
        notes.append("layout cache (PARA_LINE_SEG) of re-flowed paragraphs dropped (Hancom re-lays them out); kept for same-length box ticks")
        result["ok"] = verify["reopened"] and verify["textsFound"] and untouched_ok
        if result["ok"]:
            os.replace(tmp, out)
            tmp = None
    finally:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)
    return result
