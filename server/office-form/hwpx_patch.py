"""In-place form filling for HWPX (OWPML zip) documents.

Fidelity strategy
-----------------
* Only ``Contents/section*.xml`` members that hold an edited paragraph (and ``Preview/PrvText.txt``) are rewritten.
  Every other zip member is copied as raw bytes (local header + compressed data), so names, order, compression
  method, timestamps and payload stay identical; ``mimetype`` stays first and stored. ``image`` edits append their
  pictures as new stored members ``BinData/imageN.<ext>`` after the original ones and add a manifest item to
  ``content.hpf`` (the layout Hancom itself writes: no header binDataList).
* Inside an edited section the XML is NOT re-serialised as a whole. lxml is used to understand and edit the tree,
  but the output is produced by splicing: each edited paragraph's original byte span is replaced by the lxml
  serialisation of that paragraph only; inserted paragraphs are spliced in after their anchor; deleted ones are cut.
  All other bytes (including Hancom's own quirks such as ``" />"`` or raw CRLF in shape comments) are untouched.
* Edited paragraphs lose their ``hp:linesegarray`` (Hancom's line-layout cache). With a stale cache Hancom lays the
  new text onto the old line slots (overlapping glyphs); without one it recomputes the layout on open.

Ids (shared with the hwp module): ``pN`` = N-th section-level paragraph over all sections (empty ones counted),
``tK`` = K-th table not inside a table cell (document order, incl. tables in text boxes), ``tK.rR.cC`` = cell by its
own cellAddr, ``tK.rR.cC.pJ`` = J-th paragraph of the cell, ``tK.rR.cC.tJ...`` = nested table J inside that cell,
``f:<name>`` = 누름틀 (CLICK_HERE field) by name (a set fills every field with that name), ``x:<name>`` = check/radio
button (``x:<cell-or-paragraph id>#<k>`` when its name is not unique), kind "check" with ``checked`` and the option
caption as text. ``check`` patches only the button's ``value`` attribute bytes (layout cache kept); ``tick`` turns the
text box character (□☐▢❏❑) in front of an option into ■ (same length, layout cache kept); ``set`` refuses targets
holding check buttons.
``plain`` on set/insert_after ("auto" default | true | false): a guide-styled template run (italic or non-black, white
excepted) switches to an existing black upright charPr with the same faces/size/ratio/spacing/bold (no new charPr is
ever added; if none exists the guide style is kept and applied[].notes says so); applied[] reports "style" and
"charStyleId".
Cell ``box`` = the cell's stored size (cellSz, margins included) plus its own margins [l, r, t, b] (or the table's
inMargin when the cell has none). Outline lines flag inline objects a set would orphan (``{checkBtn×3}``...) and slots
carry them as "objects". Table captions are slots ``tK.caption`` (kind "caption", set like a cell; paragraphs
``tK.caption.pJ``). Text boxes (shape drawText outside headers/footers/memos/notes) are numbered over the document:
every paragraph is a slot ``bN.pK`` (kind "paragraph", "boxIndex": N, box = shape size + text margins, outline
``[box]``). Cells carry "header" (header rows / repeated header rows) and "decorative" (empty band/spacer cells),
outline ``[hdr]`` / ``[deco]``; labels come from ``_table_roles`` (rules agreed with the hwp module).

Editing rules (shared with the hwp module): only character data is removed — controls inside ``hp:t`` (line breaks,
tabs, marks) and every other run child (ctrl, fields, tables, pictures, check boxes) stay in place. "\\n"/"\\t" of the
new text map in order onto the paragraph's own line breaks / tabs (text goes behind them; unmatched new ones are
created; lines beyond the paragraph's line breaks become clone paragraphs). Per gap, leading same-style runs whose whole
text the new text starts with (glyph + space, "1. "...) are kept; the rest goes into the next run with text (else the
first text run), which gets the plain:auto choice. Clones are text-only (same paraPr/style, the char style the text
got, pageBreak/columnBreak reset, fresh unique ``id``). A cell set keeps the cell's first paragraph, drops its other
text-only paragraphs and empties (but keeps) ones with objects.
``Preview/PrvText.txt`` is regenerated in Hancom's format (reproduces 53/66 corpus previews exactly) when the edit falls
inside its 1022-unit window.
"""
from __future__ import annotations

import base64
import binascii
import io
import logging
import os
import random
import re
import struct
import subprocess
import sys
import tempfile
import warnings
import zipfile
import zlib
from typing import Any

from lxml import etree

_HP = "http://www.hancom.co.kr/hwpml/2011/paragraph"
_P = f"{{{_HP}}}p"
_RUN = f"{{{_HP}}}run"
_T = f"{{{_HP}}}t"
_TBL = f"{{{_HP}}}tbl"
_TR = f"{{{_HP}}}tr"
_TC = f"{{{_HP}}}tc"
_SUBLIST = f"{{{_HP}}}subList"
_LINESEG = f"{{{_HP}}}linesegarray"
_CTRL = f"{{{_HP}}}ctrl"
_FIELD_BEGIN = f"{{{_HP}}}fieldBegin"
_FIELD_END = f"{{{_HP}}}fieldEnd"
_SECPR = f"{{{_HP}}}secPr"
_BUTTONS = (f"{{{_HP}}}checkBtn", f"{{{_HP}}}radioBtn")
_BOX_EMPTY = "□☐▢❏❑"
_BOX_FULL = "■☑▣"
_DRAWTEXT = f"{{{_HP}}}drawText"
_HCORE = "http://www.hancom.co.kr/hwpml/2011/core"
_NON_BODY = ("header", "footer", "fieldBegin", "footNote", "endNote")
# Table roles (agreed with the hwp module).
_INSTRUCTION_RE = re.compile(r"작성\s*(내용|요령|방법)|해당\s*란|√|∨|체크|표시\s*\)|기재|기입")
_ROLE_LABEL_RE = re.compile(r"^(작성|입력|기재|신청|제출)\s*(자|일|일자|부서|기관|자 정보)$")
_HEADER_WORD_RE = re.compile(r"^(구\s*분|항\s*목|내\s*용|비\s*고|번\s*호|순\s*번|연\s*번|No\.?|세부\s*내용|작성\s*내용|분\s*류)$",
                             re.I)
_NUMERIC_RE = re.compile(r"^[\d\s.,\-()%~/·]+$")
_FILL_MARK_RE = re.compile(r"○○|〇〇|◯◯|ㅇㅇ|ᄋᄋ|OOO|△△|(?<![A-Za-z])[xX]{2,}(?![A-Za-z])|_{3,}")
_MM_HWP = 7200 / 25.4

_HWPUNIT_MM = 25.4 / 7200.0
_SECTION_RE = re.compile(r"^Contents/section(\d+)\.xml$")
_PARSER = etree.XMLParser(huge_tree=True, resolve_entities=False, remove_blank_text=False, strip_cdata=False)
_CHAR_ELEMENTS = {"tab": "\t", "lineBreak": "\n", "fwSpace": " ", "nbSpace": " ", "hyphen": "-"}
_PLACEHOLDER_RE = re.compile(
    r"(○○|〇〇|◯◯|ㅇㅇ|ᄋᄋ|OOO|△△|□□□|(?<![\d,.])0{3,}(?![\d,])|기관명|부서명|홍길동|\(\s*작성\s*\)|<\s*작성\s*>"
    r"|예\s*시|(?<![A-Za-z])[xX]{2,}(?![A-Za-z])|_{3,}|\(\s*성\s*명\s*\)|^\s*성\s*명\s*$)"
)
_INVALID_XML_CHARS = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")
_TOKEN_RE = re.compile(rb"<!--.*?-->|<\?.*?\?>|<!\[CDATA\[.*?\]\]>|<![^>]*>|</[^>]*>|<(?:[^>\"']|\"[^\"]*\"|'[^']*')*>", re.S)
_XMLNS_ATTR_RE = re.compile(rb"\s+xmlns(?::([\w.-]+))?=\"([^\"]*)\"")
_OUTLINE_CAP = 60000


class HwpxError(Exception):
    pass


# ----------------------------------------------------------------------------------------------------------- helpers
def _local(el) -> str:
    tag = el.tag
    if not isinstance(tag, str):
        return ""
    return tag.rsplit("}", 1)[-1]


def _int(v, default=0) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def _mm(v) -> float:
    return round(_int(v) * _HWPUNIT_MM, 1)


def _t_text(t) -> str:
    parts = [t.text or ""]
    for ch in t:
        c = _CHAR_ELEMENTS.get(_local(ch))
        if c:
            parts.append(c)
        parts.append(ch.tail or "")
    return "".join(parts)


def _para_text(p) -> str:
    return "".join(_t_text(t) for run in p.iterchildren(_RUN) for t in run.iterchildren(_T))


def _cell_paras(tc) -> list:
    sub = tc.find(_SUBLIST)
    return list(sub.iterchildren(_P)) if sub is not None else []


def _cell_text(tc) -> str:
    return "\n".join(_para_text(p) for p in _cell_paras(tc))


def _clean_text(text: str) -> str:
    return _INVALID_XML_CHARS.sub("", str(text).replace("\r\n", "\n").replace("\r", "\n"))


def _is_placeholder(text: str) -> bool:
    return bool(text.strip()) and bool(_PLACEHOLDER_RE.search(text))


def _chars(t) -> str:
    """Character data of an hp:t (its text and the tails of its child controls), controls themselves excluded."""
    return (t.text or "") + "".join(c.tail or "" for c in t)


def _strip_chars(t) -> None:
    t.text = None
    for c in t:
        c.tail = None


def _target_run(p):
    """The run whose char style new text takes: first run with character data, else first run holding hp:t, else a
    plain run, else the first run."""
    runs = list(p.iterchildren(_RUN))
    for r in runs:
        if any(_chars(t) for t in r.iterchildren(_T)):
            return r
    for r in runs:
        if r.find(_T) is not None:
            return r
    for r in runs:
        if len(r) == 0:
            return r
    return runs[0] if runs else None


def _buttons(p) -> list:
    return [ch for run in p.iterchildren(_RUN) for ch in run if ch.tag in _BUTTONS]


def _inline_items(p) -> list:
    return [ch for run in p.iterchildren(_RUN) for ch in run]


def _button_caption(p, btn) -> str:
    """Option text: the text right after the button up to the next button (or paragraph end)."""
    items = _inline_items(p)
    parts = []
    for ch in items[items.index(btn) + 1:]:
        if ch.tag in _BUTTONS:
            break
        if ch.tag == _T:
            parts.append(_t_text(ch))
    text = " ".join("".join(parts).split())
    return text or (btn.get("caption") or "").strip()


def _button_lead(p) -> str | None:
    """Text in front of the first button (e.g. "개발단계 :"), used as the group label."""
    parts = []
    for ch in _inline_items(p):
        if ch.tag in _BUTTONS:
            break
        if ch.tag == _T:
            parts.append(_t_text(ch))
    return " ".join("".join(parts).split()) or None


def _as_bool(v) -> bool:
    if isinstance(v, str):
        return v.strip().lower() not in ("false", "0", "no", "off", "unchecked", "")
    return bool(v)


def _nearest(el, tag):
    for a in el.iterancestors():
        if a.tag == tag:
            return a
    return None


def _instruction(t: str) -> bool:
    return bool(_INSTRUCTION_RE.search(t)) and not _ROLE_LABEL_RE.match(t)


def _label_like(t: str) -> bool:
    """Short, non-numeric, non-instruction text without fill markers (성명/기관명 are labels, not placeholders here)."""
    return bool(t) and len(t) <= 40 and not _FILL_MARK_RE.search(t) and not _instruction(t) \
        and not _NUMERIC_RE.match(t)


def _table_roles(cells: list, grid: dict, rows: int, cols: int) -> dict:
    """Per cell: (label, header, decorative).

    Header rows: up to 3 leading rows (≥1 data row left) whose cells are all non-empty and ≤30 chars — in a
    2-column table only if one is a header word (구분, 항목, 내용…) — or that are header-flagged (tc header="1");
    a row below the first joins only when a header cell above spans columns or reaches into it by rowSpan. A later
    row repeats the header when header-flagged, or when header-like and each cell equals the header text of its
    column (or all cells are header words). Label of a data cell: nearest label-like cell to the left (row label) +
    the header texts above (instruction-like ones skipped), joined with " / "; tables without header rows: nearest
    label-like left cell, else the label-like cell above. Decorative: empty cells of ≤3-cell bands next to title
    text, all-empty thin bands (≤5 mm), empty rows ≤2.5 mm tall, empty cells ≤3 mm wide."""
    text = {tc: " ".join(_cell_text(tc).split()) for tc, *_ in cells}
    pos = {tc: (r, c, rs, cs) for tc, r, c, rs, cs in cells}
    starting: dict[int, list] = {}
    for tc, r, *_ in cells:
        starting.setdefault(r, []).append(tc)

    def size(tc, key):
        sz = tc.find(f"{{{_HP}}}cellSz")
        return _int(sz.get(key)) if sz is not None else 0

    def blank(tc) -> bool:
        return not text[tc] and not any(ch.tag != _T for p in _cell_paras(tc) for run in p.iterchildren(_RUN)
                                        for ch in run)

    def flagged(r) -> bool:
        return bool(starting.get(r)) and all(tc.get("header") == "1" for tc in starting[r])

    def header_like(r) -> bool:
        row = starting.get(r) or []
        return bool(row) and all(text[tc] and len(text[tc]) <= 30 for tc in row)

    def header_words(r) -> bool:
        row = starting.get(r) or []
        return bool(row) and all(_HEADER_WORD_RE.match(text[tc]) for tc in row)

    hdr_rows: list[int] = []
    if rows >= 2 and cols >= 2:
        for r in range(min(3, rows - 1)):
            ok = flagged(r) or (header_like(r) and (cols >= 3 or any(_HEADER_WORD_RE.match(text[tc])
                                                                    for tc in starting[r])))
            if ok and r > 0 and not flagged(r):
                above = [tc for h in hdr_rows for tc in starting.get(h, [])]
                ok = any(pos[tc][3] > 1 or pos[tc][0] + pos[tc][2] > r for tc in above)
            if not ok:
                break
            hdr_rows.append(r)
    header_cells = {tc for r in hdr_rows for tc in starting.get(r, [])}
    first_data = (hdr_rows[-1] + 1) if hdr_rows else 0
    for r in range(first_data, rows):
        row = starting.get(r) or []
        if not row or r in hdr_rows:
            continue
        repeat = flagged(r)
        if not repeat and hdr_rows and header_like(r):
            same = all(any(grid.get((h, pos[tc][1])) is not None and text[grid[(h, pos[tc][1])]] == text[tc]
                           for h in hdr_rows) for tc in row)
            repeat = same or header_words(r)
        if repeat:
            header_cells.update(row)

    def col_path(c, below) -> list[str]:
        parts: list[str] = []
        for h in hdr_rows:
            if h >= below:
                break
            tc = grid.get((h, c))
            t = text[tc] if tc is not None else ""
            if t and not _instruction(t) and (not parts or parts[-1] != t[:60]):
                parts.append(t[:60])
        return parts

    def left_label(tc, r, c):
        fallback, seen = None, set()
        for cc in range(c - 1, -1, -1):
            other = grid.get((r, cc))
            if other is None or other is tc or other in seen:
                continue
            seen.add(other)
            t = text[other]
            if _label_like(t):
                return t[:60]
            if t and _NUMERIC_RE.match(t) and fallback is None:
                fallback = t[:60]
        return fallback

    band = (rows == 1 and cols <= 3) or (cols == 1 and rows <= 3)
    deco: set = set()
    if band:
        all_cells = [tc for tc, *_ in cells]
        if any(text[tc] for tc in all_cells):
            deco.update(tc for tc in all_cells if blank(tc))
        elif all(blank(tc) for tc in all_cells) and all(
                size(tc, "height" if rows == 1 else "width") <= 5 * _MM_HWP for tc in all_cells):
            deco.update(all_cells)
    for r in range(rows):
        covering = {grid.get((r, c)) for c in range(cols)} - {None}
        own = [tc for tc in starting.get(r, []) if pos[tc][2] == 1]
        if covering and own and all(blank(tc) for tc in covering) and \
                max(size(tc, "height") for tc in own) <= 2.5 * _MM_HWP:
            deco.update(covering)
    for tc, *_ in cells:
        if blank(tc) and 0 < size(tc, "width") <= 3 * _MM_HWP:
            deco.add(tc)

    out = {}
    for tc, r, c, rs, cs in cells:
        if tc in header_cells:
            label = " / ".join(col_path(c, r)) or None
        elif hdr_rows:
            parts = []
            first = grid.get((r, 0))  # a header table's row label is the row's first cell when it is label-like
            row_label = None
            if first is not None and first is not tc and _label_like(text[first]):
                row_label = text[first][:60]
            for x in [row_label or left_label(tc, r, c)] + col_path(c, r):
                if x and x not in parts:
                    parts.append(x)
            label = " / ".join(parts) or None
        else:
            label = left_label(tc, r, c)
            if label is None and r > 0:
                above = grid.get((r - 1, c))
                if above is not None and above is not tc and _label_like(text[above]):
                    label = text[above][:60]
        out[tc] = (label, tc in header_cells, tc in deco)
    return out


def _has_objects(p) -> bool:
    """True when the paragraph holds anything besides text (controls, tables, pictures, fields...)."""
    for run in p.iterchildren(_RUN):
        for ch in run:
            if ch.tag != _T:
                return True
    return False


# ------------------------------------------------------------------------------------------------------------ header
class _Header:
    def __init__(self, data: bytes | None):
        self.fonts: list[str] = []
        self.hangul_faces: dict[str, str] = {}
        self.char: dict[str, dict] = {}
        self.char_el: dict[str, Any] = {}
        self.line_spacing: dict[str, int | None] = {}
        if not data:
            return
        root = etree.fromstring(data, _PARSER)
        seen = set()
        for ff in root.iter("{*}fontface"):
            lang = (ff.get("lang") or "").upper()
            for font in ff.iter("{*}font"):
                face = font.get("face")
                if face and face not in seen:
                    seen.add(face)
                    self.fonts.append(face)
                if lang == "HANGUL" and face:
                    self.hangul_faces[font.get("id", "")] = face
        for cp in root.iter("{*}charPr"):
            ref = cp.find("{*}fontRef")
            ratio = cp.find("{*}ratio")
            spacing = cp.find("{*}spacing")
            self.char_el[cp.get("id", "")] = cp
            self.char[cp.get("id", "")] = {
                "name": self.hangul_faces.get(ref.get("hangul")) if ref is not None else None,
                "sizePt": _int(cp.get("height"), 1000) / 100.0,
                "bold": cp.find("{*}bold") is not None,
                "ratio": _int(ratio.get("hangul"), 100) if ratio is not None else 100,
                "spacing": _int(spacing.get("hangul"), 0) if spacing is not None else 0,
            }
        for pp in root.iter("{*}paraPr"):
            value = None
            for ls in pp.iter("{*}lineSpacing"):
                if (ls.get("type") or "").upper() == "PERCENT":
                    value = _int(ls.get("value"), None)
                break
            self.line_spacing[pp.get("id", "")] = value

    # ---- guide-style handling ("plain"): agreed with the hwp module ----
    def is_guide(self, cid: str) -> bool:
        """Guide/example text style: italic, or a text colour other than black. White/near-white text (all channels
        >= 0xE0) is not a guide: it is a label on a dark cell fill, and switching it to black would make it unreadable."""
        cp = self.char_el.get(cid)
        if cp is None:
            return False
        if cp.find("{*}italic") is not None:
            return True
        color = (cp.get("textColor") or "#000000").upper()
        if re.fullmatch(r"#[0-9A-F]{6}", color) and all(int(color[k:k + 2], 16) >= 0xE0 for k in (1, 3, 5)):
            return False
        return not self._black(cp)

    @staticmethod
    def _black(cp) -> bool:
        return (cp.get("textColor") or "#000000").upper() in ("#000000", "NONE")

    @staticmethod
    def _no_line(cp, tag: str) -> bool:
        """No underline / strikeout. Hancom writes strikeout shape="3D" for "none" (only the shape is stored)."""
        el = cp.find("{*}" + tag)
        if el is None:
            return True
        if tag == "underline":
            return (el.get("type") or "NONE").upper() == "NONE"
        return (el.get("shape") or "NONE").upper() in ("NONE", "3D")

    def is_plain(self, cid: str) -> bool:
        cp = self.char_el.get(cid)
        return cp is not None and self._black(cp) and cp.find("{*}italic") is None \
            and self._no_line(cp, "underline") and self._no_line(cp, "strikeout")

    def _key(self, cp) -> tuple:
        def attrs(tag):
            el = cp.find("{*}" + tag)
            return tuple(sorted(el.attrib.items())) if el is not None else ()
        return (attrs("fontRef"), cp.get("height"), attrs("ratio"), attrs("spacing"), cp.find("{*}bold") is not None)

    @staticmethod
    def _shape(cp) -> set:
        """Everything else about a style, for the "fewest other differences" tie-break."""
        skip = {"id", "textColor"}
        out = {("@" + k, v) for k, v in cp.attrib.items() if k not in skip}
        for ch in cp:
            if _local(ch) not in ("italic", "underline", "strikeout", "fontRef", "ratio", "spacing", "bold"):
                out.add((_local(ch), tuple(sorted(ch.attrib.items()))))
        return out

    def plain_candidates(self, cid: str) -> list[str]:
        cp = self.char_el.get(cid)
        if cp is None:
            return []
        key = self._key(cp)
        return [i for i, el in self.char_el.items() if i != cid and self.is_plain(i) and self._key(el) == key]

    def diff_count(self, a: str, b: str) -> int:
        return len(self._shape(self.char_el[a]) ^ self._shape(self.char_el[b]))

    def font_of(self, p) -> dict | None:
        run = _target_run(p)
        if run is None:
            return None
        f = self.char.get(run.get("charPrIDRef", ""))
        return dict(f) if f else None

    def spacing_of(self, p) -> int | None:
        return self.line_spacing.get(p.get("paraPrIDRef", ""))


# ----------------------------------------------------------------------------------------------------------- section
class _Section:
    def __init__(self, name: str, data: bytes):
        self.name = name
        self.data = data
        try:
            self.root = etree.fromstring(data, _PARSER)
        except etree.XMLSyntaxError as e:
            raise HwpxError(f"{name} is not readable XML (encrypted or 배포용 document?): {e}") from None
        self.elems = [e for e in self.root.iter() if isinstance(e.tag, str)]
        self.spans: dict[Any, tuple[int, int]] | None = None
        self.modified: set = set()
        self.deleted: set = set()
        self.followers: dict[Any, list] = {}
        self.attr_patches: dict[Any, dict] = {}  # check buttons -> attributes changed in place
        self.originals = set(self.root.iter(_P))
        # Enclosing paragraph of every original paragraph, as parsed (deleted paragraphs lose their live ancestry).
        self.para_parent = {p: next(p.iterancestors(_P), None) for p in self.originals}

    def orig_ancestors(self, el) -> list:
        """Original enclosing paragraphs of *el* (a paragraph, or anything inside one)."""
        p = el if el.tag == _P and el in self.originals else next(el.iterancestors(_P), None)
        out = [] if p is el else [p]
        while p is not None and p in self.para_parent:
            p = self.para_parent[p]
            out.append(p)
        return [a for a in out if a is not None]

    def build_spans(self) -> None:
        """Map every element to its byte span in the original member (needed only for splicing)."""
        spans: list[list[int]] = []
        names: list[bytes] = []
        stack: list[int] = []
        for m in _TOKEN_RE.finditer(self.data):
            tok = m.group()
            if tok.startswith((b"<!", b"<?")):
                continue
            if tok.startswith(b"</"):
                spans[stack.pop()][1] = m.end()
                continue
            spans.append([m.start(), m.end()])
            names.append(re.match(rb"<\s*([^\s/>]+)", tok).group(1).split(b":")[-1])
            if not tok.endswith(b"/>"):
                stack.append(len(spans) - 1)
        if stack or len(spans) != len(self.elems):
            raise HwpxError(f"{self.name}: byte scanner disagrees with XML parser")
        for el, nm in zip(self.elems, names):
            if _local(el).encode() != nm:
                raise HwpxError(f"{self.name}: byte scanner disagrees with XML parser at <{_local(el)}>")
        self.spans = {el: (s, e) for el, (s, e) in zip(self.elems, spans)}

    def dirty(self) -> bool:
        return bool(self.modified or self.deleted or self.followers or self.attr_patches)


# ---------------------------------------------------------------------------------------------------------- document
class _Doc:
    def __init__(self, path: str):
        self.path = path
        with open(path, "rb") as fh:
            self.raw = fh.read()
        try:
            self.zf = zipfile.ZipFile(io.BytesIO(self.raw))
        except zipfile.BadZipFile:
            raise HwpxError("not a HWPX (zip) file") from None
        names = self.zf.namelist()
        if "mimetype" in names and b"hwp" not in self.zf.read("mimetype").lower():
            raise HwpxError("mimetype is not HWPX")
        for meta in ("META-INF/manifest.xml", "META-INF/container.xml"):
            if meta in names and re.search(rb"encryption-data|EncryptedData|encrypt", self.zf.read(meta), re.I):
                raise HwpxError("document is encrypted / password protected / 배포용 (distribution) — refusing")
        for info in self.zf.infolist():
            if info.flag_bits & 0x1:
                raise HwpxError("zip member is encrypted — refusing")
        sec_names = sorted((n for n in names if _SECTION_RE.match(n)), key=lambda n: int(_SECTION_RE.match(n).group(1)))
        if not sec_names:
            raise HwpxError("no Contents/section*.xml found")
        self.header = _Header(self.zf.read("Contents/header.xml") if "Contents/header.xml" in names else None)
        self.sections = [_Section(n, self.zf.read(n)) for n in sec_names]
        self.slots: list[dict] = []
        self.outline: list[str] = []
        self.ids: dict[str, tuple] = {}
        self.btn_names: dict[str, int] = {}
        for sec in self.sections:
            for tag in _BUTTONS:
                for b in sec.root.iter(tag):
                    self.btn_names[b.get("name") or ""] = self.btn_names.get(b.get("name") or "", 0) + 1
        # Text boxes (drawText of shapes) numbered over the document; ones in headers/footers/memos/notes are left out.
        self.box_no: dict[Any, int] = {}
        for sec in self.sections:
            for dt in sec.root.iter(_DRAWTEXT):
                if not any(_local(a) in _NON_BODY for a in dt.iterancestors()):
                    self.box_no[dt] = len(self.box_no)
        self._index()

    # ----------------------------------------------------------------------------------------------------- indexing
    def _index(self) -> None:
        pn = 0
        tn = 0
        for sec in self.sections:
            for p in sec.root.iterchildren(_P):
                pid = f"p{pn}"
                pn += 1
                self.ids[pid] = ("p", sec, p)
                text = _para_text(p)
                if text.strip():
                    self._add_slot(pid, "paragraph", text, None, None, None, p)
                self._fields_in(sec, p)
                self._checks_in(sec, p, pid, None, None, 0)
                self._boxes_in(sec, p)
                for tbl in self._tables_in(p, None):
                    self._index_table(sec, tbl, f"t{tn}", tn)
                    tn += 1

    @staticmethod
    def _tables_in(scope, cell):
        """Tables inside *scope* whose nearest enclosing cell is *cell* (None = not in any cell)."""
        out = []
        for tbl in scope.iter(_TBL):
            if _nearest(tbl, _TC) is cell:
                out.append(tbl)
        return out

    def _fields_in(self, sec, p) -> None:
        for run in p.iterchildren(_RUN):
            for ctrl in run.iterchildren(_CTRL):
                for fb in ctrl.iterchildren(_FIELD_BEGIN):
                    if (fb.get("type") or "").upper() != "CLICK_HERE":
                        continue
                    name = fb.get("name") or ""
                    fid = f"f:{name}"
                    entry = self.ids.get(fid)
                    if entry:
                        entry[1].append((sec, p, fb))
                        continue
                    self.ids[fid] = ("f", [(sec, p, fb)])
                    prompt = None  # 안내문 (Direction): shown on screen while the field is unfilled
                    for prm in fb.iter("{*}stringParam"):
                        if (prm.get("name") or "").lower() == "direction":
                            prompt = (prm.text or "").strip() or None
                            break
                    label = f"{name} ({prompt})" if name and prompt else name or prompt
                    text = self._field_text(p, fb)
                    if fb.get("dirty") != "1" and prompt and text.strip() == prompt:
                        text = ""  # only the screen-only prompt is there
                    self._add_slot(fid, "field", text, label or None, None, None, p)
                    f = self.header.char.get(run.get("charPrIDRef", ""))
                    self.slots[-1]["font"] = dict(f) if f else None

    @staticmethod
    def _field_items(p, fb):
        """hp:t elements between fieldBegin *fb* and its fieldEnd in paragraph *p*, plus the begin ctrl's run."""
        begin_id = fb.get("id")
        inside = False
        ts = []
        begin_ctrl = fb.getparent()
        for run in p.iterchildren(_RUN):
            for ch in run:
                if ch is begin_ctrl:
                    inside = True
                    continue
                if not inside:
                    continue
                if ch.tag == _CTRL and any(fe.get("beginIDRef") == begin_id for fe in ch.iterchildren(_FIELD_END)):
                    return ts, True
                if ch.tag == _T:
                    ts.append(ch)
        return ts, False

    def _field_text(self, p, fb) -> str:
        ts, _ = self._field_items(p, fb)
        return "".join(_t_text(t) for t in ts)

    def _index_table(self, sec, tbl, tid: str, index: int) -> None:
        cells = []
        grid: dict[tuple[int, int], Any] = {}
        for tr in tbl.iterchildren(_TR):
            for tc in tr.iterchildren(_TC):
                addr = tc.find(f"{{{_HP}}}cellAddr")
                span = tc.find(f"{{{_HP}}}cellSpan")
                r = _int(addr.get("rowAddr")) if addr is not None else 0
                c = _int(addr.get("colAddr")) if addr is not None else 0
                rs = max(1, _int(span.get("rowSpan"), 1)) if span is not None else 1
                cs = max(1, _int(span.get("colSpan"), 1)) if span is not None else 1
                cells.append((tc, r, c, rs, cs))
                for dr in range(rs):
                    for dc in range(cs):
                        grid.setdefault((r + dr, c + dc), tc)
        rows = _int(tbl.get("rowCnt"), 0) or (max((r + rs for _, r, _, rs, _ in cells), default=0))
        cols = _int(tbl.get("colCnt"), 0) or (max((c + cs for _, _, c, _, cs in cells), default=0))
        self.outline.append(f"[{tid}] table {rows}x{cols}")
        caption = tbl.find(f"{{{_HP}}}caption")
        if caption is not None and caption.find(_SUBLIST) is not None:
            cap_id = f"{tid}.caption"
            cap_paras = _cell_paras(caption)
            self.ids[cap_id] = ("cell", sec, caption)
            cap_table = {"index": index, "row": None, "col": None, "rowSpan": None, "colSpan": None}
            self._add_slot(cap_id, "caption", _cell_text(caption), None, cap_table, None,
                           cap_paras[0] if cap_paras else None, cap_paras)
            for j, p in enumerate(cap_paras):
                self.ids[f"{cap_id}.p{j}"] = ("p", sec, p)
                if len(cap_paras) > 1:
                    self._add_slot(f"{cap_id}.p{j}", "paragraph", _para_text(p), None, cap_table, None, p)
                self._boxes_in(sec, p)
        info = _table_roles(cells, grid, rows, cols)
        in_margin = tbl.find(f"{{{_HP}}}inMargin")
        for tc, r, c, rs, cs in cells:
            cid = f"{tid}.r{r}.c{c}"
            self.ids[cid] = ("cell", sec, tc)
            paras = _cell_paras(tc)
            label, is_header, decorative = info[tc]
            sz = tc.find(f"{{{_HP}}}cellSz")
            margin = tc.find(f"{{{_HP}}}cellMargin")
            if tc.get("hasMargin") in ("0", "false") or margin is None:
                margin = in_margin if in_margin is not None else margin
            box = None
            if sz is not None:
                box = {
                    "widthMm": _mm(sz.get("width")),
                    "heightMm": _mm(sz.get("height")),
                    "marginsMm": [_mm(margin.get(k)) if margin is not None else 0.0 for k in ("left", "right", "top", "bottom")],
                }
            table = {"index": index, "row": r, "col": c, "rowSpan": rs, "colSpan": cs}
            self._add_slot(cid, "cell", _cell_text(tc), label, table, box, paras[0] if paras else None, paras,
                           extra={"header": is_header, "decorative": decorative})
            nested = 0
            k_btn = 0
            for j, p in enumerate(paras):
                pid = f"{cid}.p{j}"
                self.ids[pid] = ("p", sec, p)
                if len(paras) > 1:
                    self._add_slot(pid, "paragraph", _para_text(p), label, table, box, p)
                self._fields_in(sec, p)
                k_btn = self._checks_in(sec, p, cid, label, table, k_btn)
                self._boxes_in(sec, p)
                for tbl2 in self._tables_in(p, tc):
                    nid = f"{cid}.t{nested}"
                    self.ids[nid] = ("tbl", sec, tbl2)
                    self._index_table(sec, tbl2, nid, nested)
                    nested += 1

    def _boxes_in(self, sec, p) -> None:
        """Slots "bN.pK" for the text boxes anchored in paragraph *p* (all their paragraphs, empty ones too)."""
        for dt in p.iter(_DRAWTEXT):
            n = self.box_no.get(dt)
            if n is None or next(dt.iterancestors(_P), None) is not p:
                continue
            shape = dt.getparent()
            sz = shape.find(f"{{{_HP}}}sz")
            margin = dt.find(f"{{{_HP}}}textMargin")
            geom = None
            if sz is not None:
                geom = {"widthMm": _mm(sz.get("width")), "heightMm": _mm(sz.get("height")),
                        "marginsMm": [_mm(margin.get(k)) if margin is not None else 0.0
                                      for k in ("left", "right", "top", "bottom")]}
            for k, q in enumerate(_cell_paras(dt)):
                bid = f"b{n}.p{k}"
                self.ids[bid] = ("p", sec, q)
                self._add_slot(bid, "paragraph", _para_text(q), None, None, geom, q, extra={"boxIndex": n},
                               marker="[box]")
                self._fields_in(sec, q)
                self._checks_in(sec, q, bid, None, None, 0)
                self._boxes_in(sec, q)

    def _checks_in(self, sec, p, owner: str, label, table, k: int) -> int:
        """Slots for the check/radio buttons of paragraph *p*; returns the next per-owner button counter."""
        lead = _button_lead(p)
        full_label = " / ".join(x for x in (label, lead) if x) or None
        for btn in _buttons(p):
            name = btn.get("name") or ""
            xid = f"x:{name}" if name and self.btn_names.get(name) == 1 else f"x:{owner}#{k}"
            k += 1
            self.ids[xid] = ("x", sec, btn)
            caption = _button_caption(p, btn)
            checked = (btn.get("value") or "").upper() == "CHECKED"
            self.slots.append({
                "id": xid, "kind": "check", "text": caption, "label": full_label, "checked": checked,
                "table": table, "box": None, "font": None, "lineSpacing": None,
                "empty": False, "placeholder": False,
            })
            mark = ("◉" if checked else "○") if _local(btn) == "radioBtn" else ("☑" if checked else "☐")
            self.outline.append(f"[{xid}] {mark} {caption}")
        return k

    def _add_slot(self, sid, kind, text, label, table, box, p, scope=None, extra=None, marker=None) -> None:
        font = self.header.font_of(p) if p is not None else None
        spacing = self.header.spacing_of(p) if p is not None else None
        slot = {
            "id": sid,
            "kind": kind,
            "text": text,
            "label": label,
            "table": table,
            "box": box,
            "font": font,
            "lineSpacing": spacing,
            "empty": not text.strip(),
            "placeholder": _is_placeholder(text),
        }
        if extra:
            slot.update(extra)
        self.slots.append(slot)
        shown = text.replace("\n", " / ")
        if len(shown) > 200:
            shown = shown[:200] + "…"
        if kind != "field":
            # Inline objects a "set" would leave behind without their text (check boxes, text boxes, pictures...):
            # flag them so the caller edits paragraph-wise or uses replace instead.
            objs: dict[str, int] = {}
            for q in scope if scope is not None else ([p] if p is not None else []):
                for run in q.iterchildren(_RUN):
                    for ch in run:
                        if ch.tag not in (_T, _CTRL, _TBL, _SECPR):
                            objs[_local(ch)] = objs.get(_local(ch), 0) + 1
            if objs:
                slot["objects"] = objs
                shown += " {" + ", ".join(f"{k}×{v}" for k, v in objs.items()) + "}"
        marks = [m for m in (marker, "[hdr]" if slot.get("header") else None,
                             "[deco]" if slot.get("decorative") else None) if m]
        head = f"[{sid}]" + "".join(" " + m for m in marks)
        if kind == "caption":
            self.outline.append(f"{head} (caption) {shown}")
        elif kind == "cell" and label:
            self.outline.append(f"{head} ({label}) {shown}")
        else:
            self.outline.append(f"{head} {shown}")

    def outline_text(self) -> str:
        out, size = [], 0
        for line in self.outline:
            if size + len(line) + 1 > _OUTLINE_CAP:
                out.append("… (outline truncated)")
                break
            out.append(line)
            size += len(line) + 1
        return "\n".join(out)


# ----------------------------------------------------------------------------------------------------------- pictures
# Formats Hancom embeds as they are (BinData/<id>.<ext>, stored); anything else is refused with a hint to convert.
_IMAGE_MEDIA = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "bmp": "image/bmp"}
_PX_HWPUNIT = 75  # 1 px at 96 dpi = 7200/96 HWPUNIT: the size Hancom gives a picture inserted at 100 %


def _jpeg_info(data: bytes) -> tuple[int, int, int]:
    """(width, height, EXIF orientation) of a JPEG."""
    orientation = 1
    i = 2
    while i + 4 <= len(data):
        if data[i] != 0xFF:
            raise HwpxError("broken JPEG")
        marker = data[i + 1]
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        length = struct.unpack(">H", data[i + 2:i + 4])[0]
        seg = data[i + 4:i + 2 + length]
        if marker == 0xE1 and seg[:6] == b"Exif\0\0":
            tiff = seg[6:]
            end = "<" if tiff[:2] == b"II" else ">"
            if len(tiff) >= 8:
                ifd = struct.unpack(end + "I", tiff[4:8])[0]
                if ifd + 2 <= len(tiff):
                    for k in range(struct.unpack(end + "H", tiff[ifd:ifd + 2])[0]):
                        e = ifd + 2 + 12 * k
                        if e + 12 <= len(tiff) and struct.unpack(end + "H", tiff[e:e + 2])[0] == 0x0112:
                            orientation = struct.unpack(end + "H", tiff[e + 8:e + 10])[0]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            h, w = struct.unpack(">HH", seg[1:5])
            return w, h, orientation
        i += 2 + length
    raise HwpxError("JPEG without a frame header")


def _converted(data: bytes) -> bytes:
    """A format Hancom cannot embed, as PNG (WebP, TIFF via Pillow) or JPEG (HEIC/HEIF phone photos via macOS sips)."""
    if data[4:8] == b"ftyp" and data[8:12] in (b"heic", b"heix", b"heim", b"heis", b"hevc", b"mif1", b"msf1"):
        if sys.platform != "darwin":
            raise HwpxError("HEIC photos can only be converted on a Mac; convert it to JPEG or PNG first")
        with tempfile.TemporaryDirectory() as tmp:
            src, dst = os.path.join(tmp, "in.heic"), os.path.join(tmp, "out.jpg")
            with open(src, "wb") as f:
                f.write(data)
            try:
                done = subprocess.run(["sips", "-s", "format", "jpeg", src, "--out", dst], capture_output=True, timeout=60)
            except (subprocess.TimeoutExpired, OSError):
                raise HwpxError("converting this HEIC photo took too long or failed; convert it to JPEG or PNG first") from None
            if done.returncode != 0 or not os.path.exists(dst):
                raise HwpxError("could not convert this HEIC photo; convert it to JPEG or PNG first")
            with open(dst, "rb") as f:
                return f.read()
    try:
        from PIL import Image
        with Image.open(io.BytesIO(data)) as im:
            if im.format not in ("WEBP", "TIFF"):
                raise OSError(im.format)
            buf = io.BytesIO()
            # PNG cannot store every mode (CMYK, YCbCr, 32-bit ints ...).
            if im.mode not in ("1", "L", "LA", "P", "RGB", "RGBA", "I;16"):
                im = im.convert("RGBA" if "A" in im.getbands() else "RGB")
            im.save(buf, "PNG")
            return buf.getvalue()
    except Exception:  # noqa: BLE001 - Pillow missing, unreadable or another format: one answer for all
        raise HwpxError("not a picture Hancom can embed (PNG, JPEG, GIF, BMP; WebP, TIFF and HEIC are converted)") from None


def _image(data: bytes) -> tuple[str, bytes, int, int]:
    """(extension, bytes to embed, width px, height px). A JPEG rotated by its EXIF orientation (phone photos) is turned
    upright first: Hancom ignores the tag and would show it sideways."""
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24:
        w, h = struct.unpack(">II", data[16:24])
        ext = "png"
    elif data[:6] in (b"GIF87a", b"GIF89a"):
        w, h = struct.unpack("<HH", data[6:10])
        ext = "gif"
    elif data[:2] == b"BM" and len(data) >= 26:
        w, h = struct.unpack("<ii", data[18:26])
        h = abs(h)
        ext = "bmp"
    elif data[:3] == b"\xff\xd8\xff":
        w, h, orientation = _jpeg_info(data)
        ext = "jpg"
        if orientation != 1:
            try:
                from PIL import Image, ImageOps
            except ImportError:
                raise HwpxError("this JPEG is stored rotated (EXIF orientation); turn it upright (e.g. save it again as PNG) "
                                "and insert that file") from None
            try:
                with Image.open(io.BytesIO(data)) as im:
                    upright = ImageOps.exif_transpose(im)
                    buf = io.BytesIO()
                    upright.convert("RGB").save(buf, "JPEG", quality=92)
                    data = buf.getvalue()
                    w, h = upright.size
            except OSError:
                raise HwpxError("could not read this JPEG to turn it upright; save it again as PNG or JPEG and insert that file") from None
    else:
        return _image(_converted(data))
    if w <= 0 or h <= 0:
        raise HwpxError("image has no size")
    return ext, data, w, h


# ------------------------------------------------------------------------------------------------------------ editing
class _Editor:
    def __init__(self, doc: _Doc):
        self.doc = doc
        self.next_pid = self._first_free_pid()
        self.doc_counts = self._run_counts([sec.root for sec in doc.sections])
        # Pictures inserted by op_image: (zip member, bytes, manifest item id, media type).
        self.images: list[tuple[str, bytes, str, str]] = []

    def _first_free_pid(self) -> int:
        top = 2147483648
        for sec in self.doc.sections:
            for p in sec.root.iter(_P):
                v = _int(p.get("id"), 0)
                if v < 0xFFFF0000:
                    top = max(top, v)
        return top + 1

    def _new_pid(self) -> str:
        v = self.next_pid
        self.next_pid += 1
        return str(v)

    # ------------------------------------------------------------------ primitives
    def _mark(self, sec: _Section, p) -> None:
        sec.modified.add(p)

    @staticmethod
    def _strip_layout(p) -> None:
        for ls in list(p.iterchildren(_LINESEG)):
            p.remove(ls)

    @staticmethod
    def _fill_t(t, text: str, breaks: bool) -> None:
        for ch in list(t):
            t.remove(ch)
        pattern = r"(\t|\n)" if breaks else r"(\t)"
        parts = re.split(pattern, text)
        t.text = parts[0] or None
        last = None
        for i in range(1, len(parts), 2):
            last = etree.SubElement(t, f"{{{_HP}}}{'tab' if parts[i] == chr(9) else 'lineBreak'}")
            last.tail = parts[i + 1] or None

    @staticmethod
    def _run_counts(scopes) -> dict[str, int]:
        """Runs holding non-empty text, per charPrIDRef, inside the given elements."""
        counts: dict[str, int] = {}
        for scope in scopes:
            for run in scope.iter(_RUN):
                if any(_t_text(t).strip() for t in run.iterchildren(_T)):
                    cid = run.get("charPrIDRef", "")
                    counts[cid] = counts.get(cid, 0) + 1
        return counts

    def _choose_style(self, sec: _Section, ctx, cid: str, plain) -> tuple[str, str, list[str]]:
        """Char style for new text whose template run uses *cid*, written at paragraph *ctx*.

        plain: "auto" switches a guide style (italic or non-black) to an existing black upright variant with the same
        faces/size/ratio/spacing/bold; True forces that; False keeps the template style. Ranking of variants: runs using
        it in the same table, then within ±10 section-level paragraphs, then document-wide, then fewest other
        differences, then lowest id. No new char styles are ever added."""
        h = self.doc.header
        mode = plain if isinstance(plain, bool) else str(plain if plain is not None else "auto").strip().lower()
        if mode in (False, "false", "0", "no", "keep", "kept"):
            return cid, "kept", []
        if h.is_plain(cid):
            return cid, "plain", []
        if mode not in (True, "true", "1", "yes", "force") and not h.is_guide(cid):
            return cid, "kept", []
        cands = h.plain_candidates(cid)
        if not cands:
            return cid, "kept", [f"no existing black upright variant of char style {cid} (same font/size/ratio/spacing/"
                                 "bold); its guide style was kept"]
        tbl = _nearest(ctx, _TBL)
        in_table = self._run_counts([tbl]) if tbl is not None else {}
        top = ctx
        while top.getparent() is not None and top.getparent() is not sec.root:
            top = top.getparent()
        siblings = list(sec.root.iterchildren(_P))
        i = siblings.index(top) if top in siblings else 0
        near = self._run_counts(siblings[max(0, i - 10):i + 11])
        best = min(cands, key=lambda c: (-in_table.get(c, 0), -near.get(c, 0), -self.doc_counts.get(c, 0),
                                         h.diff_count(cid, c), _int(c)))
        return best, "plain", []

    def _style_result(self, cid: str, style: str, notes: list[str]) -> dict:
        f = self.doc.header.char.get(cid)
        res = {"font": dict(f) if f else None, "style": style, "charStyleId": _int(cid, None)}
        if notes:
            res["notes"] = notes
        return res

    @staticmethod
    def _gaps(p) -> tuple[list[list[tuple]], list[tuple]]:
        """Character-data slots of *p* split at its separators (hp:lineBreak "\\n", hp:tab "\\t" inside hp:t).

        A slot is (run, t, owner): t.text when owner is None, else owner.tail. Returns (gaps, separators)."""
        gaps: list[list[tuple]] = [[]]
        seps: list[tuple] = []
        for run in p.iterchildren(_RUN):
            for t in run.iterchildren(_T):
                gaps[-1].append((run, t, None))
                for c in t:
                    ln = _local(c)
                    if ln in ("lineBreak", "tab"):
                        seps.append(("\n" if ln == "lineBreak" else "\t", c))
                        gaps.append([])
                    gaps[-1].append((run, t, c))
        return gaps, seps

    @staticmethod
    def _slot_text(seg) -> str:
        return (seg[2].tail if seg[2] is not None else seg[1].text) or ""

    @staticmethod
    def _slot_set(seg, s: str) -> None:
        if seg[2] is not None:
            seg[2].tail = s or None
        else:
            seg[1].text = s or None

    def _fill_gap(self, sec, p, gap: list, piece: str, plain, assigned: set):
        """Write *piece* into one gap. Leading same-style stretches whose whole text *piece* starts with (bullet/icon
        glyph + space, "1. "...) keep their text and style; the rest goes into the next stretch that has text (the
        first one when there is no such prefix), whose run gets the plain:auto style choice."""
        if not gap:
            run = _target_run(p)
            if run is None:
                run = etree.SubElement(p, _RUN, {"charPrIDRef": "0"})
                ls = p.find(_LINESEG)
                if ls is not None:
                    ls.addprevious(run)
            gap = [(run, etree.SubElement(run, _T), None)]
        stretches: list[list] = []  # [charPr, [slots], text]
        for seg in gap:
            cid = seg[0].get("charPrIDRef", "")
            if stretches and stretches[-1][0] == cid:
                stretches[-1][1].append(seg)
                stretches[-1][2] += self._slot_text(seg)
            else:
                stretches.append([cid, [seg], self._slot_text(seg)])
        full = [s for s in stretches if s[2]]
        k, acc = 0, ""
        for i in range(len(full) - 1):
            acc += full[i][2]
            if not piece.startswith(acc):
                break
            if piece[len(acc):].strip():  # a prefix counts only when non-whitespace text follows it
                k = i + 1
        prefix = "".join(s[2] for s in full[:k])
        for s in full[:k]:
            assigned.update(s[1])
        if full:
            target = next(seg for seg in full[k][1] if self._slot_text(seg))
        else:
            target = gap[0]
        run = target[0]
        cid, style, notes = self._choose_style(sec, p, run.get("charPrIDRef", "0"), plain)
        if cid != run.get("charPrIDRef"):
            run.set("charPrIDRef", cid)
        self._slot_set(target, piece[len(prefix):])
        assigned.add(target)
        return target, (self._style_result(cid, style, notes), cid)

    def _set_para(self, sec: _Section, p, text: str, plain="auto") -> tuple[dict, str]:
        """Put *text* (no paragraph breaks left: "\\n" here are the paragraph's own line breaks) into *p*.

        Each "\\n"/"\\t" of the new text is matched in order onto the paragraph's next line break / tab of that type and
        the following text goes behind it; unmatched originals stay with nothing behind them, unmatched new ones are
        created. Only character data is ever removed: controls inside hp:t and every other run child stay in place.
        Returns (style report of the first gap, char style id it got)."""
        gaps, seps = self._gaps(p)
        pieces = re.split(r"(\t|\n)", text)
        assigned: set = set()
        cursor, first = self._fill_gap(sec, p, gaps[0], pieces[0], plain, assigned)
        first_t = cursor[1]
        j = 0
        for i in range(1, len(pieces), 2):
            sep, piece = pieces[i], pieces[i + 1]
            m = next((x for x in range(j, len(seps)) if seps[x][0] == sep), None)
            if m is not None:
                j = m + 1
                cursor, _ = self._fill_gap(sec, p, gaps[m + 1], piece, plain, assigned)
                continue
            run, t, owner = cursor
            el = etree.SubElement(t, f"{{{_HP}}}{'lineBreak' if sep == chr(10) else 'tab'}")
            t.insert(t.index(owner) + 1 if owner is not None else 0, el)
            el.tail = piece or None
            cursor = (run, t, el)
        for gap in gaps:
            for seg in gap:
                if seg not in assigned:
                    self._slot_set(seg, "")
        for run in p.iterchildren(_RUN):
            for t in list(run.iterchildren(_T)):
                if len(t) == 0 and not t.text and t is not cursor[1] and t is not first_t and len(run) > 1:
                    run.remove(t)
        self._strip_layout(p)
        self._mark(sec, p)
        return first

    def _clone(self, tpl, text: str, anchor_parent, char_id: str | None = None):
        """Text-only clone of paragraph *tpl* (same para style + first text run's char style), detached position."""
        attrib = dict(tpl.attrib)
        attrib["id"] = self._new_pid()
        if "pageBreak" in attrib:
            attrib["pageBreak"] = "0"
        if "columnBreak" in attrib:
            attrib["columnBreak"] = "0"
        p = etree.SubElement(anchor_parent, _P, attrib)
        trun = _target_run(tpl)
        run = etree.SubElement(p, _RUN, dict(trun.attrib) if trun is not None else {"charPrIDRef": "0"})
        if char_id is not None:
            run.set("charPrIDRef", char_id)
        t = etree.SubElement(run, _T)
        self._fill_t(t, text, breaks=False)
        return p

    def _insert_lines_after(self, sec: _Section, anchor, tpl, lines: list[str], char_id: str | None = None) -> list:
        """Insert clones of *tpl* holding *lines* after *anchor* (after anything already inserted there)."""
        if anchor.getparent() is None or anchor in sec.deleted:
            raise HwpxError("anchor paragraph was deleted by an earlier edit")
        chain = sec.followers.setdefault(anchor, [])
        cursor = chain[-1] if chain else anchor
        parent = anchor.getparent()
        new = []
        for line in lines:
            p = self._clone(tpl, line, parent, char_id)
            cursor.addnext(p)
            cursor = p
            chain.append(p)
            new.append(p)
        return new

    # ------------------------------------------------------------------ ops
    def resolve(self, sid: str):
        entry = self.doc.ids.get(sid)
        if entry is None:
            raise HwpxError(f"unknown id {sid!r}")
        if entry[0] in ("p", "cell", "tbl", "x"):
            sec, el = entry[1], entry[2]
            ancestors = list(el.iterancestors())
            if el is not sec.root and (not ancestors or ancestors[-1] is not sec.root):
                raise HwpxError(f"{sid} was removed by an earlier edit")
        return entry

    @staticmethod
    def _split_for(p, lines: list[str]) -> tuple[str, list[str]]:
        """Lines up to the paragraph's own line-break count stay in it (mapped onto its breaks); the rest are clones."""
        breaks = sum(1 for run in p.iterchildren(_RUN) for t in run.iterchildren(_T)
                     for c in t if _local(c) == "lineBreak")
        return "\n".join(lines[:breaks + 1]), lines[breaks + 1:]

    def op_set(self, sid: str, text: str, plain="auto") -> dict:
        lines = _clean_text(text).split("\n")
        entry = self.resolve(sid)
        kind = entry[0]
        if kind == "p":
            _, sec, p = entry
            if p in sec.deleted or p.getparent() is None:
                raise HwpxError("paragraph was deleted by an earlier edit")
            self._refuse_buttons(sid, [p])
            head, extra = self._split_for(p, lines)
            st, cid = self._set_para(sec, p, head, plain)
            if extra:
                self._insert_lines_after(sec, p, p, extra, cid)
            box = None
            tc = _nearest(p, _TC)
            if tc is not None:
                box = self._box(tc)
            return {"lines": lines, "box": box, "lineSpacing": self.doc.header.spacing_of(p), **st}
        if kind == "cell":
            _, sec, tc = entry
            paras = _cell_paras(tc)
            if not paras:
                raise HwpxError("cell has no paragraph")
            self._refuse_buttons(sid, paras)
            first = paras[0]
            if first in sec.deleted:
                raise HwpxError("cell's first paragraph was deleted")
            head, extra_lines = self._split_for(first, lines)
            st, cid = self._set_para(sec, first, head, plain)
            # Extra original paragraphs: text-only ones go, ones with objects (pictures, tables...) keep them but lose text.
            for extra in paras[1:]:
                if extra in sec.followers:
                    continue
                if _has_objects(extra):
                    if _para_text(extra):
                        self._clear_text(sec, extra)
                else:
                    extra.getparent().remove(extra)
                    sec.deleted.add(extra)
            if extra_lines:
                self._insert_lines_after(sec, first, first, extra_lines, cid)
            return {"lines": lines, "box": self._box(tc), "lineSpacing": self.doc.header.spacing_of(first), **st}
        if kind == "f":
            occurrences = entry[1]
            joined = "\n".join(lines)
            for sec, p, fb in occurrences:
                ts, closed = self.doc._field_items(p, fb)
                if not closed:
                    raise HwpxError("field spans several paragraphs; not supported")
                if ts:
                    tgt = ts[0]
                    for t in ts[1:]:
                        t.getparent().remove(t)
                else:
                    ctrl = fb.getparent()
                    tgt = etree.SubElement(ctrl.getparent(), _T)
                    ctrl.addnext(tgt)
                self._fill_t(tgt, joined, breaks=True)
                # Like Hancom: the value takes the char style of the run holding the fieldBegin (not the prompt's
                # red-italic style), and dirty="1" tells readers the content is a value, not the prompt.
                begin_run = fb.getparent().getparent()
                if tgt.getparent() is not begin_run and begin_run.get("charPrIDRef") is not None:
                    tgt.getparent().set("charPrIDRef", begin_run.get("charPrIDRef"))
                fb.set("dirty", "1")
                self._strip_layout(p)
                self._mark(sec, p)
            _, p0, fb0 = occurrences[0]
            f = self.doc.header.char.get(fb0.getparent().getparent().get("charPrIDRef", ""))
            tc = _nearest(p0, _TC)
            return {"lines": lines, "font": dict(f) if f else None, "box": self._box(tc) if tc is not None else None,
                    "lineSpacing": self.doc.header.spacing_of(p0), "count": len(occurrences)}
        raise HwpxError(f"id {sid!r} is a table; use a cell or paragraph id")

    @staticmethod
    def _refuse_buttons(sid: str, paras: list) -> None:
        n = sum(len(_buttons(p)) for p in paras)
        if n:
            raise HwpxError(
                f"{sid} contains {n} check button(s); set would orphan them. Use op 'check' (x:… ids or option=) for "
                "the boxes, and 'replace' or the ids of its text-only paragraphs for the text")

    def _target_paras(self, sid: str):
        entry = self.resolve(sid)
        if entry[0] == "p":
            return entry[1], [entry[2]]
        if entry[0] == "cell":
            return entry[1], _cell_paras(entry[2])
        raise HwpxError(f"id {sid!r} must be a cell or paragraph id")

    def op_check(self, sid: str, value: bool, option: str | None) -> dict:
        if sid.startswith("x:"):
            entry = self.resolve(sid)
            sec, btn = entry[1], entry[2]
            p = _nearest(btn, _P)
        else:
            if not option:
                raise HwpxError("check on a cell/paragraph id needs 'option' (the caption of the box)")
            sec, paras = self._target_paras(sid)
            want = " ".join(str(option).split())
            cands = [(p, b, _button_caption(p, b)) for p in paras for b in _buttons(p)]
            hits = [c for c in cands if c[2] == want] or [c for c in cands if want in c[2]]
            if len(hits) != 1:
                found = ", ".join(repr(c[2]) for c in cands) or "none"
                raise HwpxError(f"option {want!r} matches {len(hits)} check buttons in {sid} (captions: {found})")
            p, btn, _ = hits[0]
        if p is None or p.getparent() is None or any(a in sec.deleted for a in btn.iterancestors(_P)):
            raise HwpxError("check button was deleted by an earlier edit")
        state = "CHECKED" if value else "UNCHECKED"
        changed = [btn]
        group = btn.get("radioGroupName") or ""
        if value and _local(btn) == "radioBtn" and group:
            for other in sec.root.iter(_BUTTONS[1]):
                if other is not btn and other.get("radioGroupName") == group and other.get("value") == "CHECKED":
                    changed.append(other)
        for b in changed:
            v = state if b is btn else "UNCHECKED"
            if b.get("value") != v:
                b.set("value", v)
                sec.attr_patches.setdefault(b, {})["value"] = v
        tc = _nearest(btn, _TC)
        return {"lines": [], "font": None, "box": self._box(tc) if tc is not None else None, "lineSpacing": None,
                "option": _button_caption(p, btn), "checked": value}

    def op_tick(self, sid: str, option: str, value: bool) -> dict:
        """Text check box: the box character right before *option* becomes ■ (or back to □ when value is false)."""
        want = option.strip()
        if not want:
            raise HwpxError("tick needs 'option' (the text right after the box)")
        sec, paras = self._target_paras(sid)
        boxes, new = (_BOX_EMPTY, "■") if value else (_BOX_FULL, "□")
        pat = re.compile("([" + re.escape(boxes) + "])[ \t\u3000\u00a0]*" + re.escape(want))
        hits = []
        for p in paras:
            chars: list[str] = []
            owners: list[tuple] = []
            for run in p.iterchildren(_RUN):
                for t in run.iterchildren(_T):
                    pieces = [(t, "text", t.text or "")]
                    for ch in t:
                        pieces.append((None, None, _CHAR_ELEMENTS.get(_local(ch), "")))
                        pieces.append((ch, "tail", ch.tail or ""))
                    for holder, attr, s in pieces:
                        for i, c in enumerate(s):
                            chars.append(c)
                            owners.append((holder, attr, i))
            hits += [(p, owners[m.start(1)]) for m in pat.finditer("".join(chars))]
        if len(hits) != 1:
            state = "empty" if value else "ticked"
            raise HwpxError(f"{len(hits)} {state} text box(es) ({boxes}) found right before {want!r} in {sid}")
        p, (holder, attr, i) = hits[0]
        s = getattr(holder, attr)
        setattr(holder, attr, s[:i] + new + s[i + 1:])
        self._mark(sec, p)  # same character count: the paragraph's layout cache stays valid, so it is kept
        tc = _nearest(p, _TC)
        return {"lines": [f"{new} {want}"], "font": None, "box": self._box(tc) if tc is not None else None,
                "lineSpacing": None, "option": want, "checked": value}

    def _clear_text(self, sec, p) -> None:
        """Remove the character data of *p*; controls inside hp:t (line breaks, tabs, marks) stay."""
        for r in p.iterchildren(_RUN):
            for t in list(r.iterchildren(_T)):
                _strip_chars(t)
                if len(t) == 0:
                    r.remove(t)
        self._strip_layout(p)
        self._mark(sec, p)

    def _box(self, tc) -> dict | None:
        sz = tc.find(f"{{{_HP}}}cellSz")
        if sz is None:
            return None
        margin = tc.find(f"{{{_HP}}}cellMargin")
        if tc.get("hasMargin") in ("0", "false") or margin is None:
            tbl = _nearest(tc, _TBL)
            im = tbl.find(f"{{{_HP}}}inMargin") if tbl is not None else None
            margin = im if im is not None else margin
        return {"widthMm": _mm(sz.get("width")), "heightMm": _mm(sz.get("height")),
                "marginsMm": [_mm(margin.get(k)) if margin is not None else 0.0 for k in ("left", "right", "top", "bottom")]}

    def _para_of(self, sid: str):
        entry = self.resolve(sid)
        if entry[0] == "p":
            return entry[1], entry[2]
        if entry[0] == "cell":
            paras = [p for p in _cell_paras(entry[2])]
            if not paras:
                raise HwpxError("cell has no paragraph")
            return entry[1], paras[-1]
        raise HwpxError(f"id {sid!r} is not a paragraph id")

    def op_insert_after(self, sid: str, text: str, like: str | None, plain="auto") -> dict:
        sec, anchor = self._para_of(sid)
        if like:
            _, tpl = self._para_of(like)
        else:
            tpl = anchor
        lines = _clean_text(text).split("\n")
        trun = _target_run(tpl)
        cid, style, notes = self._choose_style(sec, anchor, trun.get("charPrIDRef", "0") if trun is not None else "0", plain)
        self._insert_lines_after(sec, anchor, tpl, lines, cid)
        tc = _nearest(anchor, _TC)
        return {"lines": lines, "box": self._box(tc) if tc is not None else None,
                "lineSpacing": self.doc.header.spacing_of(tpl), **self._style_result(cid, style, notes)}

    def op_delete(self, sid: str) -> dict:
        entry = self.resolve(sid)
        if entry[0] != "p":
            raise HwpxError("delete takes a paragraph id (to empty a cell use set with \"\")")
        _, sec, p = entry
        parent = p.getparent()
        if parent is None or p in sec.deleted:
            raise HwpxError("paragraph already deleted")
        if p.find(f"{_RUN}/{_SECPR}") is not None:
            raise HwpxError("paragraph carries the section definition (secPr); refusing to delete it")
        if len(list(parent.iterchildren(_P))) <= 1:
            raise HwpxError("refusing to delete the last paragraph of its cell/caption/text box/section")
        controls = sorted({_local(ch) for r in p.iterchildren(_RUN) for ch in r if ch.tag != _T})
        parent.remove(p)
        sec.deleted.add(p)
        res = {"lines": [], "font": None, "box": None, "lineSpacing": None}
        if controls:
            res["removedControls"] = controls
        return res

    def op_replace(self, find: str, replace: str) -> dict:
        if not find:
            raise HwpxError("replace needs a non-empty 'find'")
        replace = _clean_text(replace).replace("\n", " ")
        count = 0
        for sec in self.doc.sections:
            for t in list(sec.root.iter(_T)):
                n = 0
                if t.text and find in t.text:
                    n += t.text.count(find)
                    t.text = t.text.replace(find, replace)
                for ch in t:
                    if ch.tail and find in ch.tail:
                        n += ch.tail.count(find)
                        ch.tail = ch.tail.replace(find, replace)
                if n:
                    count += n
                    p = _nearest(t, _P)
                    if p is not None:
                        self._strip_layout(p)
                        self._mark(sec, p)
            # Then matches split across runs (a label partly in another character style): the replacement takes the
            # first run's style, the matched text leaves the following runs.
            for p in list(sec.root.iter(_P)):
                n = _replace_across_runs(p, find, replace)
                if n:
                    count += n
                    self._strip_layout(p)
                    self._mark(sec, p)
        if not count:
            raise HwpxError(f"replace: {find!r} not found")
        return {"lines": [], "font": None, "box": None, "lineSpacing": None, "count": count}

    def op_image(self, sid: str, data: bytes, width_mm=None, height_mm=None) -> dict:
        """Inline picture (placed like a character, as Hancom inserts one): at the end of paragraph *sid*, or in a new
        paragraph at the end of cell *sid*. It is as wide as the cell (body) allows, never wider than its own size at
        100 %, keeps its proportions, and is no taller than height_mm when given."""
        try:
            ext, data, px_w, px_h = _image(data)
        except struct.error:
            raise HwpxError("the picture is truncated or damaged") from None
        entry = self.resolve(sid)
        if entry[0] == "p":
            sec, p = entry[1], entry[2]
            if p in sec.deleted or p.getparent() is None:
                raise HwpxError("paragraph was deleted by an earlier edit")
            tc = _nearest(p, _TC)
        elif entry[0] == "cell":
            sec, tc = entry[1], entry[2]
            paras = _cell_paras(tc)
            if not paras:
                raise HwpxError("cell has no paragraph")
            p = None
        else:
            raise HwpxError(f"id {sid!r} must be a cell or paragraph id")
        anchor_el = p if p is not None else tc
        if any(_local(a) == "drawText" for a in anchor_el.iterancestors()):
            raise HwpxError("pictures go into body paragraphs or table cells, not into text boxes")
        prefix = next((k for k, v in sec.root.nsmap.items() if v == _HCORE), None)
        if prefix is None:
            raise HwpxError(f"{sec.name} does not declare the Hancom core namespace; cannot add a picture")
        box = self._box(tc) if tc is not None else None
        if tc is not None:
            sz = tc.find(f"{{{_HP}}}cellSz")
            margin = tc.find(f"{{{_HP}}}cellMargin")
            if tc.get("hasMargin") in ("0", "false") or margin is None:
                tbl = _nearest(tc, _TBL)
                margin = tbl.find(f"{{{_HP}}}inMargin") if tbl is not None else margin
            avail = _int(sz.get("width") if sz is not None else 0) - (
                _int(margin.get("left")) + _int(margin.get("right")) if margin is not None else 0)
        else:
            page = sec.root.find(f".//{{{_HP}}}pagePr")
            pm = page.find(f"{{{_HP}}}margin") if page is not None else None
            if page is None or pm is None:
                raise HwpxError(f"{sec.name} has no page setup; cannot size the picture")
            width = _int(page.get("height")) if page.get("landscape") == "NARROWLY" else _int(page.get("width"))
            avail = width - _int(pm.get("left")) - _int(pm.get("right")) - _int(pm.get("gutter"))
        if avail <= 0:
            raise HwpxError("no room for a picture here")
        nat_w, nat_h = px_w * _PX_HWPUNIT, px_h * _PX_HWPUNIT
        notes = []
        w = round(width_mm / _HWPUNIT_MM) if width_mm else min(avail, nat_w)
        if w > avail:
            notes.append(f"widthMm {width_mm} is wider than the space ({_mm(avail)} mm); used {_mm(avail)} mm")
            w = avail
        h = round(w * nat_h / nat_w)
        if height_mm and h > round(height_mm / _HWPUNIT_MM):
            cap = round(height_mm / _HWPUNIT_MM)
            w, h = max(1, round(w * cap / h)), cap
        if box and h / 7200 * 25.4 > box["heightMm"] - box["marginsMm"][2] - box["marginsMm"][3]:
            notes.append(f"the picture ({_mm(h)} mm) is taller than the cell ({box['heightMm']} mm); the row grows to fit "
                         "it (pass heightMm to keep the row height)")
        # Manifest id and part name unique in the package (and among pictures added by earlier edits).
        names = set(self.doc.zf.namelist()) | {m for m, *_ in self.images}
        hpf = next((n for n in names if n.endswith("content.hpf")), None)
        if hpf is None:
            raise HwpxError("package has no content.hpf manifest")
        taken = set(re.findall(rb'\bid="([^"]+)"', self.doc.zf.read(hpf))) | {i.encode() for _, _, i, _ in self.images}
        n = 1
        while f"image{n}".encode() in taken or f"BinData/image{n}.{ext}" in names:
            n += 1
        item = f"image{n}"
        self.images.append((f"BinData/{item}.{ext}", data, item, _IMAGE_MEDIA[ext]))
        shape_ids = {v for s in self.doc.sections for el in s.root.iter() if isinstance(el.tag, str)
                     for v in (el.get("id"), el.get("instid")) if v}
        z = max([_int(el.get("zOrder"), -1) for el in sec.root.iter() if isinstance(el.tag, str)] + [-1]) + 1

        def fresh() -> str:
            while True:
                v = str(random.randint(1 << 28, (1 << 31) - 1))
                if v not in shape_ids:
                    shape_ids.add(v)
                    return v

        hp = lambda tag: f"{{{_HP}}}{tag}"  # noqa: E731
        hc = lambda tag: f"{{{_HCORE}}}{tag}"  # noqa: E731
        pic = etree.Element(hp("pic"), {"id": fresh(), "zOrder": str(z), "numberingType": "PICTURE", "textWrap": "TOP_AND_BOTTOM",
                                        "textFlow": "BOTH_SIDES", "lock": "0", "dropcapstyle": "None", "href": "",
                                        "groupLevel": "0", "instid": fresh(), "reverse": "0"})
        etree.SubElement(pic, hp("offset"), {"x": "0", "y": "0"})
        etree.SubElement(pic, hp("orgSz"), {"width": str(w), "height": str(h)})
        etree.SubElement(pic, hp("curSz"), {"width": str(w), "height": str(h)})
        etree.SubElement(pic, hp("flip"), {"horizontal": "0", "vertical": "0"})
        etree.SubElement(pic, hp("rotationInfo"), {"angle": "0", "centerX": str(w // 2), "centerY": str(h // 2), "rotateimage": "1"})
        rendering = etree.SubElement(pic, hp("renderingInfo"))
        for matrix in ("transMatrix", "scaMatrix", "rotMatrix"):
            etree.SubElement(rendering, hc(matrix), {"e1": "1", "e2": "0", "e3": "0", "e4": "0", "e5": "1", "e6": "0"})
        etree.SubElement(pic, hc("img"), {"binaryItemIDRef": item, "bright": "0", "contrast": "0", "effect": "REAL_PIC", "alpha": "0"})
        rect = etree.SubElement(pic, hp("imgRect"))
        for k, (x, y) in enumerate(((0, 0), (w, 0), (w, h), (0, h))):
            etree.SubElement(rect, hc(f"pt{k}"), {"x": str(x), "y": str(y)})
        etree.SubElement(pic, hp("imgClip"), {"left": "0", "right": str(nat_w), "top": "0", "bottom": str(nat_h)})
        etree.SubElement(pic, hp("inMargin"), {"left": "0", "right": "0", "top": "0", "bottom": "0"})
        etree.SubElement(pic, hp("imgDim"), {"dimwidth": str(nat_w), "dimheight": str(nat_h)})
        etree.SubElement(pic, hp("effects"))
        etree.SubElement(pic, hp("sz"), {"width": str(w), "widthRelTo": "ABSOLUTE", "height": str(h), "heightRelTo": "ABSOLUTE", "protect": "0"})
        etree.SubElement(pic, hp("pos"), {"treatAsChar": "1", "affectLSpacing": "0", "flowWithText": "1", "allowOverlap": "0",
                                          "holdAnchorAndSO": "0", "vertRelTo": "PARA", "horzRelTo": "PARA", "vertAlign": "TOP",
                                          "horzAlign": "LEFT", "vertOffset": "0", "horzOffset": "0"})
        etree.SubElement(pic, hp("outMargin"), {"left": "0", "right": "0", "top": "0", "bottom": "0"})
        if p is None:
            # Anchor on the last ORIGINAL paragraph: followers of paragraphs inserted during this fill are not written
            # out, while the anchor's follower chain keeps earlier insertions (and their order) intact.
            last = next((q for q in reversed(paras) if q in sec.originals), paras[-1])
            p = self._insert_lines_after(sec, last, last, [""])[0]
            run = next(p.iterchildren(_RUN))
            run.insert(0, pic)
        else:
            trun = _target_run(p)
            run = etree.Element(_RUN, {"charPrIDRef": trun.get("charPrIDRef", "0") if trun is not None else "0"})
            run.append(pic)
            etree.SubElement(run, _T)
            runs = list(p.iterchildren(_RUN))
            if runs:
                runs[-1].addnext(run)
            else:
                p.insert(0, run)
            self._strip_layout(p)
            self._mark(sec, p)
        res = {"lines": [], "font": None, "box": box, "lineSpacing": None,
               "image": {"item": item, "pixels": [px_w, px_h], "widthMm": _mm(w), "heightMm": _mm(h)}}
        if notes:
            res["notes"] = notes
        return res


def _text_pieces(p) -> list:
    """The paragraph's own text as [element, attribute] pieces in reading order ('text' of an hp:t, 'tail' of a child
    inside it), with None where a control, tab or other non-text element interrupts the text."""
    pieces: list = []
    for run in p.iterchildren(_RUN):
        for ch in run:
            if ch.tag != _T:
                pieces.append(None)
                continue
            pieces.append([ch, "text"])
            for sub in ch:
                pieces.append(None)
                pieces.append([sub, "tail"])
    return pieces


def _replace_across_runs(p, find: str, replace: str) -> int:
    """Replaces occurrences of find that span two or more consecutive text pieces of one paragraph (single-piece
    matches are already replaced). Returns the number replaced."""
    n = 0
    while n < 10000:  # one match per pass; the bound stops a replacement that keeps re-forming a match
        pieces = _text_pieces(p)
        spans, text = [], ""
        for piece in pieces:
            if piece is None:
                text += "\0"
                spans.append(None)
                continue
            s = getattr(piece[0], piece[1]) or ""
            spans.append((len(text), len(text) + len(s), piece))
            text += s
        found = None
        start = 0
        while (i := text.find(find, start)) >= 0:
            covered = [sp for sp in spans if sp and sp[0] < i + len(find) and sp[1] > i]
            if len(covered) > 1:
                found = (i, covered)
                break
            start = i + 1
        if found is None:
            return n
        i, covered = found
        end = i + len(find)
        for k, (a, b, (el, attr)) in enumerate(covered):
            s = getattr(el, attr) or ""
            head = s[: max(0, i - a)] if k == 0 else ""
            tail = s[end - a:] if b > end else ""
            setattr(el, attr, (head + (replace if k == 0 else "") + tail) or None)
        n += 1
    return n


# --------------------------------------------------------------------------------------------------------- splicing
def _serialize(el) -> bytes:
    """lxml serialisation of one element for splicing back in place: drop the xmlns declarations lxml copies from the
    ancestors (they are in scope at the splice point), keep any the element declares itself."""
    data = etree.tostring(el, encoding="UTF-8", xml_declaration=False, with_tail=False)
    parent = el.getparent()
    inherited = parent.nsmap if parent is not None else {}
    m = _TOKEN_RE.match(data)

    def strip(decl):
        prefix = decl.group(1).decode() if decl.group(1) else None
        return b"" if inherited.get(prefix) == decl.group(2).decode() else decl.group(0)

    return _XMLNS_ATTR_RE.sub(strip, m.group()) + data[m.end():]


def _splice_section(sec: _Section) -> tuple[bytes, set[int], set[int], dict[int, dict]]:
    """New member bytes, plus original-paragraph positions that were edited (dirty) / rewritten wholesale (covering)."""
    sec.build_spans()
    dirty = set(sec.modified) | set(sec.deleted) | set(sec.followers)
    covering = sec.modified | sec.deleted
    ops = []
    for el in dirty:
        if el not in sec.originals:
            continue
        if any(a in covering for a in sec.orig_ancestors(el)):
            continue
        s, e = sec.spans[el]
        tail = b"".join(_serialize(f) for f in sec.followers.get(el, []) if f.getparent() is not None)
        if el in sec.deleted:
            ops.append((s, e, tail))
        elif el in sec.modified:
            ops.append((s, e, _serialize(el) + tail))
        else:
            ops.append((e, e, tail))
    # Check-button value changes: rewrite only the button's start tag, unless an enclosing paragraph is re-serialised.
    elem_pos = {el: i for i, el in enumerate(sec.elems)}
    patched: dict[int, dict] = {}
    for btn, attrs in sec.attr_patches.items():
        patched[elem_pos[btn]] = dict(attrs)
        if any(a in covering for a in sec.orig_ancestors(btn)) or any(a in covering for a in btn.iterancestors(_P)):
            continue
        s, _ = sec.spans[btn]
        tag = _TOKEN_RE.match(sec.data, s).group()
        end = s + len(tag)
        for k, v in attrs.items():
            tag, n = re.subn(rb'(\s' + k.encode() + rb'=")[^"]*(")', lambda m: m.group(1) + v.encode() + m.group(2), tag)
            if n != 1:
                raise HwpxError(f"{sec.name}: cannot patch {k} on <{_local(btn)}>")
        ops.append((s, end, tag))
    ops.sort(key=lambda o: (o[0], o[1]))
    out = bytearray()
    cur = 0
    for s, e, payload in ops:
        if s < cur:
            raise HwpxError(f"{sec.name}: overlapping edits")
        out += sec.data[cur:s]
        out += payload
        cur = e
    out += sec.data[cur:]
    pos = {el: i for i, el in enumerate(e for e in sec.elems if e.tag == _P)}
    return (bytes(out), {pos[el] for el in dirty if el in pos}, {pos[el] for el in covering if el in pos}, patched)


# -------------------------------------------------------------------------------------------------------------- zip
def _rewrite_zip(raw: bytes, zf: zipfile.ZipFile, replacements: dict[str, bytes],
                 additions: list[tuple[str, bytes]] = ()) -> bytes:
    """The package with *replacements* rewritten in place and *additions* appended as new stored members (pictures are
    compressed already; Hancom stores its own BinData the same way)."""
    infos = zf.infolist()
    if any(i.file_size >= 0xFFFFFFFF or i.compress_size >= 0xFFFFFFFF or i.header_offset >= 0xFFFFFFFF for i in infos):
        raise HwpxError("ZIP64 packages are not supported")
    eocd = raw.rfind(b"PK\x05\x06")
    if eocd < 0:
        raise HwpxError("zip end record not found")
    _sig, disk, cd_disk, n_disk, n_total, cd_size, cd_off, clen = struct.unpack_from("<IHHHHIIH", raw, eocd)
    if disk or cd_disk or n_disk != n_total or n_total != len(infos):
        raise HwpxError("multi-disk / inconsistent zip")
    order = sorted(infos, key=lambda i: i.header_offset)
    ends = {}
    for k, info in enumerate(order):
        ends[info.filename] = order[k + 1].header_offset if k + 1 < len(order) else cd_off
    out = bytearray()
    new_meta: dict[str, tuple[int, int, int, int, int]] = {}
    for info in order:
        start = info.header_offset
        new_off = len(out)
        if info.filename not in replacements:
            out += raw[start:ends[info.filename]]
            new_meta[info.filename] = (new_off, info.flag_bits, info.CRC, info.compress_size, info.file_size)
            continue
        payload = replacements[info.filename]
        if info.compress_type == zipfile.ZIP_STORED:
            comp = payload
        elif info.compress_type == zipfile.ZIP_DEFLATED:
            c = zlib.compressobj(6, zlib.DEFLATED, -15)
            comp = c.compress(payload) + c.flush()
        else:
            raise HwpxError(f"unsupported compression method {info.compress_type} for {info.filename}")
        crc = binascii.crc32(payload) & 0xFFFFFFFF
        (sig, ver, flags, method, mtime, mdate, _crc, _cs, _us, nlen, xlen) = struct.unpack_from("<IHHHHHIIIHH", raw, start)
        if sig != 0x04034B50:
            raise HwpxError("bad local file header")
        name_extra = raw[start + 30:start + 30 + nlen + xlen]
        flags &= ~0x08
        out += struct.pack("<IHHHHHIIIHH", sig, ver, flags, method, mtime, mdate, crc, len(comp), len(payload), nlen, xlen)
        out += name_extra + comp
        new_meta[info.filename] = (new_off, flags, crc, len(comp), len(payload))
    added: list[tuple[bytes, int, int, int]] = []
    if additions:
        first = order[0].header_offset
        mtime, mdate = struct.unpack_from("<HH", raw, first + 10)
        for name, payload in additions:
            encoded = name.encode("ascii")
            crc = binascii.crc32(payload) & 0xFFFFFFFF
            added.append((encoded, len(out), crc, len(payload)))
            out += struct.pack("<IHHHHHIIIHH", 0x04034B50, 20, 0, 0, mtime, mdate, crc, len(payload), len(payload), len(encoded), 0)
            out += encoded + payload
    # Central directory: original records, patched offsets/sizes.
    new_cd_off = len(out)
    pos = cd_off
    for _ in range(n_total):
        if raw[pos:pos + 4] != b"PK\x01\x02":
            raise HwpxError("bad central directory")
        nlen, xlen, mlen = struct.unpack_from("<HHH", raw, pos + 28)
        rec = bytearray(raw[pos:pos + 46 + nlen + xlen + mlen])
        name = bytes(rec[46:46 + nlen])
        flags_orig = struct.unpack_from("<H", rec, 8)[0]
        fname = name.decode("utf-8" if flags_orig & 0x800 else "cp437")
        off, flags, crc, csize, usize = new_meta[fname]
        struct.pack_into("<H", rec, 8, flags)
        struct.pack_into("<III", rec, 16, crc, csize, usize)
        struct.pack_into("<I", rec, 42, off)
        out += rec
        pos += len(rec)
    for encoded, off, crc, size in added:
        out += struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, 0, 0, mtime, mdate, crc, size, size, len(encoded), 0, 0, 0, 0, 0, off)
        out += encoded
    cd_len = len(out) - new_cd_off
    end = bytearray(raw[eocd:eocd + 22 + clen])
    struct.pack_into("<HH", end, 8, n_total + len(added), n_total + len(added))
    struct.pack_into("<II", end, 12, cd_len, new_cd_off)
    out += end
    return bytes(out)


# ---------------------------------------------------------------------------------------------------------- preview
# Reverse-engineered from the corpus: a paragraph is its runs in order (tab -> " ", soft line break -> ""), a table is
# "<cell>" per cell (cell paragraphs joined by " ", a new line before each cell that starts at column 0), a text box
# is "<its paragraphs>" inline; header/footer/fields/notes contribute nothing. Paragraphs end with CRLF and the whole
# text is cut at 1022 UTF-16 units, closed with ">" when the cut falls inside "<...>".
_PREVIEW_LIMIT = 1022
_PREVIEW_CHARS = {"tab": " ", "lineBreak": "", "fwSpace": " ", "nbSpace": " ", "hyphen": "-"}
_OPEN, _CLOSE = "\x01", "\x02"  # structural brackets (text may contain literal "<"/">"); XML text never has these


def _preview_para(p) -> str:
    out: list[str] = []
    for run in p.iterchildren(_RUN):
        for ch in run:
            if ch.tag == _T:
                out.append(ch.text or "")
                for c in ch:
                    out.append(_PREVIEW_CHARS.get(_local(c), ""))
                    out.append(c.tail or "")
            elif ch.tag == _TBL:
                out.append(_preview_table(ch))
            elif ch.tag != _CTRL:
                dt = ch.find(f"{{{_HP}}}drawText")
                sub = dt.find(_SUBLIST) if dt is not None else None
                if sub is not None:
                    out.append(_OPEN + " ".join(_preview_para(q) for q in sub.iterchildren(_P)) + _CLOSE)
    return "".join(out)


def _preview_table(tbl) -> str:
    out: list[str] = []
    for tr in tbl.iterchildren(_TR):
        for tc in tr.iterchildren(_TC):
            addr = tc.find(f"{{{_HP}}}cellAddr")
            if out and addr is not None and addr.get("colAddr") == "0":
                out.append("\r\n")
            out.append(_OPEN + " ".join(_preview_para(q) for q in _cell_paras(tc)) + _CLOSE)
    return "".join(out)


def _preview_text(sections: list[_Section]) -> str:
    full = "".join(_preview_para(p) + "\r\n" for sec in sections for p in sec.root.iterchildren(_P))
    units = depth = 0
    for i, ch in enumerate(full):
        n = 2 if ord(ch) > 0xFFFF else 1
        if units + n > _PREVIEW_LIMIT:
            full = full[:i] + ("\ufffd" if units < _PREVIEW_LIMIT else "") + (">" if depth > 0 else "")
            break
        units += n
        depth += (ch == _OPEN) - (ch == _CLOSE)
    return full.replace(_OPEN, "<").replace(_CLOSE, ">")


# ------------------------------------------------------------------------------------------------------------- public
def inspect(path: str) -> dict:
    doc = _Doc(path)
    return {"format": "hwpx", "fonts": list(doc.header.fonts), "slots": doc.slots, "outline": doc.outline_text()}


def fill(path: str, out: str, edits: list[dict]) -> dict:
    applied: list[dict] = []
    failed: list[dict] = []
    verify = {"reopened": False, "textsFound": False, "untouchedIdentical": False, "notes": []}
    result = {"ok": False, "applied": applied, "failed": failed, "verify": verify}
    try:
        doc = _Doc(path)
    except (HwpxError, OSError) as e:
        failed.append({"edit": None, "error": str(e)})
        return result
    if os.path.abspath(out) == os.path.abspath(path):
        failed.append({"edit": None, "error": "out must differ from path (the source is never modified)"})
        return result
    preview_before = _preview_text(doc.sections)
    ed = _Editor(doc)
    for edit in edits:
        try:
            op = edit.get("op")
            if op == "set":
                res = ed.op_set(str(edit["id"]), edit.get("text") or "", edit.get("plain", "auto"))
            elif op == "insert_after":
                res = ed.op_insert_after(str(edit["id"]), edit.get("text") or "", edit.get("like"),
                                         edit.get("plain", "auto"))
            elif op == "delete":
                res = ed.op_delete(str(edit["id"]))
            elif op == "check":
                res = ed.op_check(str(edit["id"]), _as_bool(edit.get("value", True)), edit.get("option"))
            elif op == "tick":
                res = ed.op_tick(str(edit["id"]), str(edit.get("option") or ""), _as_bool(edit.get("value", True)))
            elif op == "replace":
                res = ed.op_replace(str(edit.get("find") or ""), str(edit.get("replace") or ""))
            elif op == "image":
                res = ed.op_image(str(edit["id"]), base64.b64decode(edit["data"], validate=True),
                                  edit.get("widthMm"), edit.get("heightMm"))
            else:
                raise HwpxError(f"unknown op {op!r}")
            applied.append({"id": edit.get("id", edit.get("find")), "op": op, **res})
        except (HwpxError, KeyError, TypeError, ValueError, AttributeError, binascii.Error, struct.error, OSError,
                subprocess.TimeoutExpired) as e:
            failed.append({"edit": {k: v for k, v in edit.items() if k != "data"}, "error": str(e) or e.__class__.__name__})
    if failed:
        return result
    expected = _final_texts(doc)

    replacements: dict[str, bytes] = {}
    checks: dict[str, list] = {}
    try:
        for sec in doc.sections:
            if sec.dirty():
                data, dirty_idx, covering_idx, patched = _splice_section(sec)
                replacements[sec.name] = data
                checks[sec.name] = (dirty_idx, covering_idx, patched)
        names = doc.zf.namelist()
        if replacements and "Preview/PrvText.txt" in names:
            orig_prv_raw = doc.zf.read("Preview/PrvText.txt")
            enc = "utf-16" if orig_prv_raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8"
            new_prv = _preview_text(doc.sections)
            if new_prv != preview_before:  # only when the edit shows up inside the stored preview window
                replacements["Preview/PrvText.txt"] = new_prv.encode(enc)
                if orig_prv_raw.decode(enc, "replace") != preview_before:
                    verify["notes"].append("Preview/PrvText.txt regenerated; the source preview was not reproducible "
                                           "exactly, so its format is approximated")
                else:
                    verify["notes"].append("Preview/PrvText.txt regenerated in Hancom's format")
        additions = [(member, data) for member, data, _, _ in ed.images]
        if ed.images:
            hpf = next(n for n in names if n.endswith("content.hpf"))
            manifest = replacements.get(hpf, doc.zf.read(hpf))
            close = re.search(rb"</(\w+:)?manifest>", manifest)
            if close is None:
                raise HwpxError(f"{hpf} has no manifest")
            items = b"".join(b'<' + (close.group(1) or b"") + b'item id="' + item.encode() + b'" href="' + member.encode()
                             + b'" media-type="' + media.encode() + b'" isEmbeded="1"/>' for member, _, item, media in ed.images)
            replacements[hpf] = manifest[:close.start()] + items + manifest[close.start():]
        package = _rewrite_zip(doc.raw, doc.zf, replacements, additions)
    except HwpxError as e:
        failed.append({"edit": None, "error": str(e)})
        return result

    out_dir = os.path.dirname(os.path.abspath(out)) or "."
    try:
        fd, tmp = tempfile.mkstemp(prefix=".hwpxfill-", suffix=".hwpx", dir=out_dir)
    except OSError as e:
        failed.append({"edit": None, "error": f"cannot write next to {out}: {e}"})
        return result
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(package)
        os.chmod(tmp, 0o644)
        _verify(doc, tmp, replacements, checks, expected, verify, ed.images)
        if verify["reopened"] and verify["textsFound"] and verify["untouchedIdentical"] and verify.get("picturesFound", True):
            os.replace(tmp, out)
            tmp = None
            result["ok"] = True
        else:
            failed.append({"edit": None, "error": "verification failed: " + "; ".join(verify["notes"])})
    finally:
        if tmp and os.path.exists(tmp):
            os.remove(tmp)
    return result


def _final_texts(doc: _Doc) -> list[str]:
    """Text the output must contain: every character-data piece of the edited and inserted paragraphs as they ended up
    (texts an earlier edit wrote and a later one replaced are rightly absent). Pieces are checked one by one because
    readers put inline objects (text boxes...) between them."""
    out: list[str] = []
    for sec in doc.sections:
        paras = list(sec.modified) + [f for chain in sec.followers.values() for f in chain]
        for p in paras:
            ancestors = list(p.iterancestors())
            if not ancestors or ancestors[-1] is not sec.root:
                continue  # removed by a later edit (lxml keeps detached nodes in the same document)
            if any(_local(a) in ("header", "footer", "fieldBegin", "footNote", "endNote") for a in ancestors):
                continue  # memos, headers/footers, notes are not part of the plain-text export
            for run in p.iterchildren(_RUN):
                for t in run.iterchildren(_T):
                    for s in [t.text] + [c.tail for c in t]:
                        if s and s.strip() and s not in out:
                            out.append(s)
    return out


def _norm(s: str) -> str:
    return re.sub(r"\s+", "", s)


def _verify(doc: _Doc, tmp: str, replacements: dict, checks: dict, expected: list[str], verify: dict,
            images: list[tuple[str, bytes, str, str]] = ()) -> None:
    notes = verify["notes"]
    # 1. zip members: same names/order/compression, added pictures after them; untouched members byte-identical.
    ok_zip = True
    with zipfile.ZipFile(tmp) as nz:
        old_infos, new_infos = doc.zf.infolist(), nz.infolist()
        if [i.filename for i in old_infos] + [m for m, *_ in images] != [i.filename for i in new_infos]:
            ok_zip = False
            notes.append("zip member list/order changed")
        if images:
            # 1b. every added picture is stored as given, listed in the manifest and placed in a section.
            hpf = next(n for n in nz.namelist() if n.endswith("content.hpf"))
            manifest = nz.read(hpf)
            placed = b"".join(nz.read(name) for name in replacements if _SECTION_RE.match(name))
            missing = [item for member, data, item, _ in images
                       if nz.read(member) != data or f'id="{item}" href="{member}"'.encode() not in manifest
                       or f'binaryItemIDRef="{item}"'.encode() not in placed]
            verify["picturesFound"] = not missing
            notes.append(f"pictures not stored, listed or placed: {', '.join(missing)}" if missing
                         else f"{len(images)} picture(s) stored in BinData, listed in {hpf} and placed")
        for a, b in zip(old_infos, new_infos):
            if a.compress_type != b.compress_type:
                ok_zip = False
                notes.append(f"compression changed for {a.filename}")
            nb = nz.read(b.filename)  # also checks CRC
            if a.filename not in replacements and doc.zf.read(a.filename) != nb:
                ok_zip = False
                notes.append(f"untouched member differs: {a.filename}")
            elif a.filename in replacements and nb != replacements[a.filename]:
                ok_zip = False
                notes.append(f"edited member not stored as built: {a.filename}")
        if new_infos and (new_infos[0].filename != "mimetype" or new_infos[0].compress_type != zipfile.ZIP_STORED) \
                and old_infos and old_infos[0].filename == "mimetype":
            ok_zip = False
            notes.append("mimetype is not first/stored")
        # 2. inside edited sections: every untouched paragraph serialises identically (C14N), in order.
        ok_xml = True
        for name, (dirty_idx, covering_idx, patched) in checks.items():
            sec = next(s for s in doc.sections if s.name == name)
            try:
                new_root = etree.fromstring(nz.read(name), _PARSER)
            except etree.XMLSyntaxError as e:
                ok_xml = False
                notes.append(f"{name} not well-formed after edit: {e}")
                continue
            orig_root = etree.fromstring(sec.data, _PARSER)  # fresh, unedited parse of the source member
            if dict(new_root.attrib) != dict(orig_root.attrib) or new_root.nsmap != orig_root.nsmap \
                    or [c.tag for c in new_root if c.tag != _P] != [c.tag for c in orig_root if c.tag != _P]:
                ok_xml = False
                notes.append(f"{name}: section root changed")
            # Expected state: the source with the in-place check-button value changes applied.
            fresh_all = [e for e in orig_root.iter() if isinstance(e.tag, str)]
            for idx, attrs in patched.items():
                for k, v in attrs.items():
                    fresh_all[idx].set(k, v)
            if patched:
                notes.append(f"{name}: {len(patched)} check button value(s) patched in place (start tag only)")
            fresh = list(orig_root.iter(_P))
            fresh_pos = {el: i for i, el in enumerate(fresh)}
            excluded = set()
            for i in dirty_idx:  # an edited paragraph and its enclosing paragraphs are not "untouched"
                excluded.add(i)
                excluded.update(fresh_pos[a] for a in fresh[i].iterancestors(_P))
            for i in covering_idx:  # everything inside a rewritten/deleted paragraph is covered by it
                excluded.update(fresh_pos[d] for d in fresh[i].iter(_P))
            want = []
            for i, el in enumerate(fresh):
                if i in excluded:
                    continue
                a = next(el.iterancestors(_P), None)
                if a is None or fresh_pos[a] in excluded:  # maximal untouched unit
                    want.append(etree.tostring(el, method="c14n"))
            k = 0
            for el in new_root.iter(_P):
                if k >= len(want):
                    break
                if etree.tostring(el, method="c14n") == want[k]:
                    k += 1
            if k != len(want):
                ok_xml = False
                notes.append(f"{name}: {len(want) - k} untouched paragraph(s) differ")
            else:
                notes.append(f"{name}: all {len(want)} untouched paragraph unit(s) identical (C14N, in order)")
    verify["untouchedIdentical"] = ok_zip and ok_xml
    if ok_zip:
        notes.append(f"{len(doc.zf.infolist()) - len(replacements)} untouched zip member(s) byte-identical, "
                     f"order and compression preserved; rewritten: {', '.join(sorted(replacements)) or 'none'}")
    # 3. independent reader (its own failure logging is muted; the failure is reported in notes instead).
    hwpx_log = logging.getLogger("hwpx")  # children ("hwpx.oxml...") inherit this effective level
    old_level = hwpx_log.level
    hwpx_log.setLevel(logging.CRITICAL + 1)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            from hwpx import HwpxDocument
            from hwpx.tools.exporter import export_text
            hd = HwpxDocument.open(tmp)
            text = export_text(hd)
        verify["reopened"] = True
    except Exception as e:  # noqa: BLE001 - any reader failure means the output is not trustworthy
        notes.append(f"python-hwpx could not reopen output: {e}")
        return
    finally:
        hwpx_log.setLevel(old_level)
    hay = _norm(text)
    missing = [line for line in expected if _norm(line) and _norm(line) not in hay]
    verify["textsFound"] = not missing
    if missing:
        notes.append("texts not found by python-hwpx: " + "; ".join(m[:40] for m in missing[:5]))
    else:
        notes.append(f"python-hwpx reopened output; {len([e for e in expected if _norm(e)])} expected text line(s) found")
