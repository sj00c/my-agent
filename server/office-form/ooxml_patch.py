"""In-place form filling for OOXML packages (.pptx / .xlsx).

Fidelity strategy
-----------------
* The package is rewritten member by member in the original order with the original compression method,
  timestamps and attributes; every member we did not edit is copied with byte-identical (decompressed) content.
* PPTX: only the edited slide parts are re-serialised (lxml, original XML declaration kept verbatim).
* XLSX: edits are byte-level splices — only the edited `<c>` elements, appended `<si>` items / count attributes of
  sharedStrings.xml and (when formulas exist) `calcPr fullCalcOnLoad` in workbook.xml change. Sheets can be >100 MB
  (1M styled empty rows), so sheets are never re-serialised.
* python-pptx / openpyxl are used only as independent readers to verify the written output.

Ids
---
* pptx: ``s{n}.sp{id}`` text shape (slide n is 1-based in presentation order, id = cNvPr id),
  ``s{n}.sp{id}.p{k}`` k-th paragraph (listed when a shape has 2+ paragraphs),
  ``s{n}.sp{id}.r{r}.c{c}`` table cell (0-based grid row/col), ``….r{r}.c{c}.p{k}`` paragraph in a cell.
  inspect also returns ``slides``: per slide its layout name and placeholder shapes (to pick a slide to duplicate).
* xlsx: ``Sheet name!B4``. ``table`` = {"index": sheet index, "row"/"col": 1-based sheet row/col, spans from merges}.

PPTX-only ops (besides set / insert_after / delete / replace)
-------------------------------------------------------------
* ``{"op":"add_slide","like":"s3","after":"s2"|"end"?,"set":{"sp2":"제목","sp5":"첫 줄\n\t하위 항목"}?}`` duplicates
  slide ``like`` (same layout; media shared, notes/comments dropped; charts/SmartArt/OLE refused) after ``after``
  (default: after ``like``), then sets texts by the shape ids of the source slide. In every set, leading tabs
  mean "template level + n" (cloning a source paragraph already at that level when one exists, else setting
  ``a:pPr lvl``). applied[].id is the new slide's final position id.
* ``{"op":"delete_slide","id":"s5"}`` removes a slide (and its part, rels, notes and content-type override when
  nothing else references it); the last slide cannot be deleted.
Slide ids in all edits are the ORIGINAL inspect ids.
"""
from __future__ import annotations

import copy
import datetime as _dt
import io
import os
import posixpath
import random
import re
import zipfile

from lxml import etree

__all__ = ["inspect", "fill"]

_NS = {
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
    "x": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
}
_A = "{%s}" % _NS["a"]
_P = "{%s}" % _NS["p"]
_R = "{%s}" % _NS["r"]
_X = "{%s}" % _NS["x"]
_EMU_MM = 36000.0
_OUTLINE_CAP = 60000
_XLSX_SLOT_CAP = 4000
_PARSER = etree.XMLParser(huge_tree=True, resolve_entities=False, remove_blank_text=False)

_PLACEHOLDER_RE = re.compile(
    r"[○◯●]{2,}|ㅇㅇ|[O○]{3}|0{3,}|기관명|부서명|소속명|성명|\(작성\)|작성\s*요령|예시|홍길동|[xX]{2,}|_{3,}"
    r"|△△|□□|◇◇|YYYY|yyyy|\(\s+\)"
)
_HANGUL_RE = re.compile(r"[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]")

# Typefaces that only exist on one platform (or only with Hancom Office installed).
_MAC_ONLY = {
    "Apple SD Gothic Neo", "AppleGothic", "AppleMyungjo", "Apple Myungjo", "Helvetica Neue", "Helvetica",
    "Lucida Grande", "Avenir", "Avenir Next", "Menlo", "PingFang SC", "Hiragino Sans", "Nanum Gothic",
    "Apple 산돌고딕 Neo", "애플고딕", "애플명조", ".AppleSystemUIFont", "SF Pro", "SF Pro Display",
}
_HANCOM_PREFIXES = ("HY", "한컴", "함초롬", "휴먼", "양재", "Haansoft")


# ----------------------------------------------------------------------------------------------- package helpers
_OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"


def _open_zip(path: str) -> zipfile.ZipFile:
    with open(path, "rb") as fh:
        head = fh.read(8)
    if head == _OLE_MAGIC:
        encrypted = False
        try:
            import olefile

            with olefile.OleFileIO(path) as ole:
                encrypted = ole.exists("EncryptionInfo") or ole.exists("EncryptedPackage")
        except Exception:
            pass
        if encrypted:
            raise ValueError("encrypted / password- or DRM-protected Office file: cannot be read or filled; "
                             "ask the sender for an unprotected copy")
        raise ValueError("legacy binary Office file (.xls/.ppt) saved with an OOXML extension: not supported")
    if not zipfile.is_zipfile(path):
        raise ValueError("not an OOXML zip package (corrupt or DRM-wrapped file)")
    return zipfile.ZipFile(path)


class _Pkg:
    def __init__(self, path: str):
        self.path = path
        self.z = _open_zip(path)
        self.names = set(self.z.namelist())
        self._xml: dict[str, etree._Element] = {}
        self._raw: dict[str, bytes] = {}

    def raw(self, name: str) -> bytes:
        if name not in self._raw:
            self._raw[name] = self.z.read(name)
        return self._raw[name]

    def xml(self, name: str):
        if name not in self._xml:
            self._xml[name] = etree.fromstring(self.raw(name), _PARSER)
        return self._xml[name]

    def rels(self, name: str) -> list[tuple[str, str, str]]:
        """[(rId, type, absolute target)] of a part (external targets skipped)."""
        d, b = posixpath.split(name)
        rp = posixpath.join(d, "_rels", b + ".rels")
        if rp not in self.names:
            return []
        out = []
        for r in self.xml(rp):
            if r.get("TargetMode") == "External":
                continue
            tgt = r.get("Target", "")
            tgt = tgt[1:] if tgt.startswith("/") else posixpath.normpath(posixpath.join(d, tgt))
            out.append((r.get("Id"), r.get("Type", ""), tgt))
        return out

    def rel_by_type(self, name: str, suffix: str):
        for _, typ, tgt in self.rels(name):
            if typ.endswith(suffix) and tgt in self.names:
                return tgt
        return None


_DECL_RE = re.compile(rb"^(?:\xef\xbb\xbf)?\s*<\?xml[^>]*\?>[ \t\r\n]*")


def _serialize(orig: bytes, root) -> bytes:
    m = _DECL_RE.match(orig)
    head = m.group(0) if m else b""
    return head + etree.tostring(root.getroottree(), encoding="UTF-8", xml_declaration=False)


def _write_pkg(src: zipfile.ZipFile, out: str, changed: dict[str, bytes | None]) -> None:
    """changed: name -> new bytes (replace, or append when the member is new) / None (remove the member)."""
    known = set(src.namelist())
    with zipfile.ZipFile(out, "w", allowZip64=True) as zo:
        for info in src.infolist():
            data = changed[info.filename] if info.filename in changed else src.read(info.filename)
            if data is None:
                continue
            zi = zipfile.ZipInfo(info.filename, info.date_time)
            zi.compress_type = info.compress_type
            zi.external_attr = info.external_attr
            zi.create_system = info.create_system
            zi.comment = info.comment
            zo.writestr(zi, data)
        for name, data in changed.items():
            if name not in known and data is not None:
                zi = zipfile.ZipInfo(name, _dt.datetime.now().timetuple()[:6])
                zi.compress_type = zipfile.ZIP_DEFLATED
                zo.writestr(zi, data)


def _compare_pkg(src: zipfile.ZipFile, out_path: str, changed: dict[str, bytes | None]) -> tuple[bool, str]:
    known = set(src.namelist())
    expected = [i.filename for i in src.infolist() if not (i.filename in changed and changed[i.filename] is None)]
    expected += [n for n, d in changed.items() if n not in known and d is not None]
    with zipfile.ZipFile(out_path) as zo:
        if [i.filename for i in zo.infolist()] != expected:
            return False, "member list/order differs"
        n = 0
        for ia in src.infolist():
            if ia.filename in changed:
                continue
            ib = zo.getinfo(ia.filename)
            if ia.compress_type != ib.compress_type:
                return False, f"compression differs for {ia.filename}"
            if ia.CRC != ib.CRC or src.read(ia.filename) != zo.read(ib.filename):
                return False, f"untouched member {ia.filename} differs"
            n += 1
    edited = sorted(k for k, v in changed.items() if v is not None and k in known)
    added = sorted(k for k, v in changed.items() if v is not None and k not in known)
    removed = sorted(k for k, v in changed.items() if v is None)
    msg = (f"{n} untouched zip members byte-identical (decompressed) with same compression and order; "
           f"edited parts: {edited}")
    if added:
        msg += f"; added parts: {added}"
    if removed:
        msg += f"; removed parts: {removed}"
    return True, msg


def _is_placeholder_text(text: str) -> bool:
    return bool(text) and bool(_PLACEHOLDER_RE.search(text))


def _outline_line(slot: dict) -> str:
    t = slot["text"].replace("\n", " ⏎ ")
    if len(t) > 200:
        t = t[:200] + "…"
    lab = slot.get("label")
    return f"[{slot['id']}] " + (f"{lab} | " if lab else "") + t


def _clip(s: str | None, n: int = 40) -> str | None:
    if not s:
        return None
    s = " ".join(s.split())
    return s if len(s) <= n else s[:n] + "…"


def _font_warnings(fonts: set[str]) -> list[str]:
    w = []
    for f in sorted(fonts):
        if f in _MAC_ONLY:
            w.append(f"font '{f}' exists only on macOS: Windows will substitute it")
        elif f.startswith(_HANCOM_PREFIXES):
            w.append(f"font '{f}' ships with Hancom Office only: PowerPoint/Excel without Hancom fonts substitute it")
    return w


# ============================================================================================================ PPTX
def _ln(el) -> str:
    return etree.QName(el).localname if isinstance(el.tag, str) else ""


def _int(v, d=0) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return d


def _theme_fonts(theme) -> dict[str, str]:
    out: dict[str, str] = {}
    if theme is None:
        return out
    for key, tag in (("mj", "majorFont"), ("mn", "minorFont")):
        f = theme.find(f".//a:fontScheme/a:{tag}", _NS)
        if f is None:
            continue
        hang = f.find("a:font[@script='Hang']", _NS)
        hang_tf = hang.get("typeface", "") if hang is not None else ""
        for sub, short in (("latin", "lt"), ("ea", "ea"), ("cs", "cs")):
            e = f.find(f"a:{sub}", _NS)
            out[f"{key}-{short}"] = e.get("typeface", "") if e is not None else ""
        out[f"{key}-hang"] = hang_tf
        # PowerPoint resolves an empty theme ea face through the script table of the text's language (ko -> Hang).
        if not out[f"{key}-ea"]:
            out[f"{key}-ea"] = hang_tf
    return out


def _resolve_tf(tf: str | None, theme: dict[str, str]) -> str | None:
    if not tf:
        return None
    if tf.startswith("+mj-") or tf.startswith("+mn-"):
        return theme.get(tf[1:]) or None
    return tf


_PH_NORM = {"ctrTitle": "title", "subTitle": "body", "obj": "body", "body": "body", "title": "title"}
_TEXT_PH = {"title", "ctrTitle", "subTitle", "body", "obj"}


def _ph(sp):
    ph = sp.find("./*/p:nvPr/p:ph", _NS)
    if ph is None:
        return None
    return ph.get("type", "obj"), ph.get("idx")


def _find_ph(root, ptype: str, idx, by_idx: bool):
    cands = []
    for sp in root.iterfind(".//p:sp", _NS):
        info = _ph(sp)
        if info:
            cands.append((sp, info))
    if by_idx and idx is not None:
        for sp, (t, i) in cands:
            if i == idx:
                return sp
    norm = _PH_NORM.get(ptype, ptype)
    for sp, (t, i) in cands:
        if _PH_NORM.get(t, t) == norm:
            return sp
    return None


class _SlideCtx:
    def __init__(self, pkg: _Pkg, slide_part: str, pres_root):
        self.part = slide_part
        self.root = pkg.xml(slide_part)
        self.layout = pkg.rel_by_type(slide_part, "/slideLayout")
        self.master = pkg.rel_by_type(self.layout, "/slideMaster") if self.layout else None
        theme_part = pkg.rel_by_type(self.master, "/theme") if self.master else None
        self.layout_root = pkg.xml(self.layout) if self.layout else None
        self.master_root = pkg.xml(self.master) if self.master else None
        self.theme = _theme_fonts(pkg.xml(theme_part) if theme_part else None)
        self.default_style = pres_root.find("p:defaultTextStyle", _NS)

    def chain(self, sp) -> list:
        """slide shape + inherited layout/master placeholder shapes."""
        out = [sp]
        info = _ph(sp)
        if not info:
            return out
        lay = _find_ph(self.layout_root, info[0], info[1], True) if self.layout_root is not None else None
        if lay is not None:
            out.append(lay)
            linfo = _ph(lay)
            ptype = linfo[0] if linfo else info[0]
        else:
            ptype = info[0]
        if self.master_root is not None:
            mas = _find_ph(self.master_root, ptype, None, False)
            if mas is not None:
                out.append(mas)
        return out

    def lst_styles(self, chain: list, is_table: bool) -> list:
        lsts = []
        for sp in chain:
            l = sp.find("p:txBody/a:lstStyle", _NS)
            if l is not None:
                lsts.append(l)
        if not is_table:
            info = _ph(chain[0])
            if info and self.master_root is not None:
                name = "titleStyle" if _PH_NORM.get(info[0]) == "title" else (
                    "bodyStyle" if info[0] in _TEXT_PH else "otherStyle")
                st = self.master_root.find(f"p:txStyles/p:{name}", _NS)
                if st is not None:
                    lsts.append(st)
        if self.default_style is not None:
            lsts.append(self.default_style)
        return lsts


def _first_rpr(p):
    """(rPr-ish element or None, has_run) for the first text run of a paragraph."""
    for ch in p:
        n = _ln(ch)
        if n in ("r", "fld"):
            return ch.find("a:rPr", _NS), True
    return p.find("a:endParaRPr", _NS), False


def _para_text(p) -> str:
    parts = []
    for ch in p:
        n = _ln(ch)
        if n in ("r", "fld"):
            t = ch.find("a:t", _NS)
            parts.append(t.text or "" if t is not None else "")
        elif n == "br":
            parts.append("\n")
    return "".join(parts)


def _body_text(txBody) -> str:
    if txBody is None:
        return ""
    return "\n".join(_para_text(p) for p in txBody.findall("a:p", _NS))


def _font_of(ctx: _SlideCtx, p, lsts: list, style_font_ref: str | None, text: str, autofit) -> dict | None:
    if p is None:
        return None
    lvl = _int(p.find("a:pPr", _NS).get("lvl") if p.find("a:pPr", _NS) is not None else 0) + 1
    rpr, _ = _first_rpr(p)
    cands = [rpr] + [l.find(f"a:lvl{lvl}pPr/a:defRPr", _NS) for l in lsts]
    cands = [c for c in cands if c is not None]

    def first_attr(attr):
        for c in cands:
            if c.get(attr) is not None:
                return c.get(attr)
        return None

    def first_face(tag):
        for c in cands:
            e = c.find(f"a:{tag}", _NS)
            if e is not None and e.get("typeface"):
                return e.get("typeface")
        return None

    sz = first_attr("sz")
    b = first_attr("b")
    spc = first_attr("spc")
    ref = style_font_ref or "mn"
    latin = _resolve_tf(first_face("latin") or f"+{ref}-lt", ctx.theme)
    ea = _resolve_tf(first_face("ea") or f"+{ref}-ea", ctx.theme)
    name = ea if (ea and (_HANGUL_RE.search(text) or not text.strip())) else (latin or ea)
    out = {"name": name, "sizePt": (_int(sz, 1800) / 100.0), "bold": b in ("1", "true"), "ratio": 100,
           "spacing": (_int(spc) / 100.0 if spc else 0), "latin": latin, "ea": ea}
    if autofit is not None and autofit.get("fontScale"):
        out["autofitScale"] = _int(autofit.get("fontScale"), 100000) / 1000.0
    return out


def _line_spacing(p, lsts: list):
    if p is None:
        return None
    ppr = p.find("a:pPr", _NS)
    lvl = _int(ppr.get("lvl") if ppr is not None else 0) + 1
    cands = [ppr] + [l.find(f"a:lvl{lvl}pPr", _NS) for l in lsts]
    for c in cands:
        if c is None:
            continue
        ln = c.find("a:lnSpc", _NS)
        if ln is not None:
            pct = ln.find("a:spcPct", _NS)
            return round(_int(pct.get("val"), 100000) / 1000.0, 1) if pct is not None else None
    return 100.0


def _xfrm(el):
    x = el.find("p:spPr/a:xfrm", _NS)
    if x is None:
        x = el.find("p:xfrm", _NS)
    if x is None:
        return None
    off, ext = x.find("a:off", _NS), x.find("a:ext", _NS)
    if off is None or ext is None:
        return None
    return _int(off.get("x")), _int(off.get("y")), _int(ext.get("cx")), _int(ext.get("cy"))


def _walk_tree(container, xf, out):
    sx, sy, tx, ty = xf
    for el in container:
        n = _ln(el)
        if n == "sp":
            out.append(("sp", el, xf))
        elif n == "graphicFrame":
            if el.find(".//a:tbl", _NS) is not None:
                out.append(("tbl", el, xf))
        elif n == "grpSp":
            x = el.find("p:grpSpPr/a:xfrm", _NS)
            nxf = xf
            if x is not None:
                off, ext = x.find("a:off", _NS), x.find("a:ext", _NS)
                choff, chext = x.find("a:chOff", _NS), x.find("a:chExt", _NS)
                if None not in (off, ext, choff, chext):
                    gx = _int(chext.get("cx"))
                    gy = _int(chext.get("cy"))
                    ksx = _int(ext.get("cx")) / gx if gx else 1.0
                    ksy = _int(ext.get("cy")) / gy if gy else 1.0
                    itx = _int(off.get("x")) - _int(choff.get("x")) * ksx
                    ity = _int(off.get("y")) - _int(choff.get("y")) * ksy
                    nxf = (sx * ksx, sy * ksy, sx * itx + tx, sy * ity + ty)
            _walk_tree(el, nxf, out)


def _body_margins(chain: list) -> list[float]:
    keys = (("lIns", 91440), ("rIns", 91440), ("tIns", 45720), ("bIns", 45720))
    out = []
    for k, d in keys:
        v = None
        for sp in chain:
            bp = sp.find("p:txBody/a:bodyPr", _NS)
            if bp is not None and bp.get(k) is not None:
                v = _int(bp.get(k), d)
                break
        out.append(round((d if v is None else v) / _EMU_MM, 2))
    return out


def _pptx_scan(pkg: _Pkg):
    """Returns (slots, refs, warnings, slide_parts, slides_info). refs: id -> dict(kind, el, part, ...)."""
    pres_part = "ppt/presentation.xml"
    if pres_part not in pkg.names:
        pres_part = pkg.rel_by_type("", "/officeDocument") or pres_part
    pres = pkg.xml(pres_part)
    rmap = {rid: tgt for rid, _t, tgt in pkg.rels(pres_part)}
    slide_parts = []
    for s in pres.iterfind("p:sldIdLst/p:sldId", _NS):
        tgt = rmap.get(s.get(_R + "id"))
        if tgt and tgt in pkg.names:
            slide_parts.append(tgt)

    slots: list[dict] = []
    refs: dict[str, dict] = {}
    warnings: list[str] = []
    slides_info: list[dict] = []
    missing_ea = 0
    tbl_index = 0
    for sn, part in enumerate(slide_parts, 1):
        ctx = _SlideCtx(pkg, part, pres)
        tree = ctx.root.find("p:cSld/p:spTree", _NS)
        lay_csld = ctx.layout_root.find("p:cSld", _NS) if ctx.layout_root is not None else None
        info = {"id": f"s{sn}", "layout": lay_csld.get("name") if lay_csld is not None else None,
                "hidden": ctx.root.get("show") in ("0", "false"), "placeholders": []}
        for ph in (tree.iter(_P + "ph") if tree is not None else ()):
            shape = ph.getparent().getparent().getparent()
            cnv = shape.find("./*/p:cNvPr", _NS)
            if cnv is None:
                continue
            body = shape.find("p:txBody", _NS)
            info["placeholders"].append({"id": f"s{sn}.sp{cnv.get('id')}", "type": ph.get("type", "obj"),
                                         "name": cnv.get("name"), "empty": not _body_text(body).strip()})
        slides_info.append(info)
        if tree is None:
            continue
        items: list = []
        _walk_tree(tree, (1.0, 1.0, 0.0, 0.0), items)
        units = []
        seen_ids: dict[str, int] = {}
        for kind, el, xf in items:
            cnv = el.find("./*/p:cNvPr", _NS)
            sid = cnv.get("id", "0") if cnv is not None else "0"
            seen_ids[sid] = seen_ids.get(sid, 0) + 1
            base = f"s{sn}.sp{sid}" + (f"_{seen_ids[sid]}" if seen_ids[sid] > 1 else "")
            chain = ctx.chain(el) if kind == "sp" else [el]
            rect = None
            for c in chain:
                rect = _xfrm(c)
                if rect:
                    break
            sx, sy, tx, ty = xf
            if rect:
                rect = (rect[0] * sx + tx, rect[1] * sy + ty, rect[2] * sx, rect[3] * sy)
            else:
                rect = (0, 0, 0, 0)
            units.append((round(rect[1] / 180000), rect[0], kind, el, base, chain, rect, cnv, xf[0]))
        units.sort(key=lambda u: (u[0], u[1]))

        for _, _, kind, el, base, chain, rect, cnv, gsx in units:
            name = cnv.get("name", "") if cnv is not None else ""
            if kind == "sp":
                txBody = el.find("p:txBody", _NS)
                info = _ph(el)
                is_txbox = el.find("p:nvSpPr/p:cNvSpPr[@txBox='1']", _NS) is not None
                if txBody is None and not (info and info[0] in _TEXT_PH):
                    continue
                text = _body_text(txBody)
                if not text.strip() and not info and not is_txbox:
                    continue  # decorative shape
                label = f"{info[0]} ({name})" if info else name or None
                lsts = ctx.lst_styles(chain, False)
                fref = el.find("p:style/a:fontRef", _NS)
                fref_key = {"major": "mj", "minor": "mn"}.get(fref.get("idx")) if fref is not None else None
                if fref_key is None and info and _PH_NORM.get(info[0]) == "title":
                    fref_key = "mj"
                bp = txBody.find("a:bodyPr", _NS) if txBody is not None else None
                autofit = bp.find("a:normAutofit", _NS) if bp is not None else None
                paras = txBody.findall("a:p", _NS) if txBody is not None else []
                p0 = next((p for p in paras if p.find("a:r", _NS) is not None), paras[0] if paras else None)
                font = _font_of(ctx, p0, lsts, fref_key, text, autofit)
                if font and _HANGUL_RE.search(text) and not font.get("ea"):
                    missing_ea += 1
                box = {"widthMm": round(rect[2] / _EMU_MM, 1), "heightMm": round(rect[3] / _EMU_MM, 1),
                       "marginsMm": _body_margins(chain)}
                slot = {"id": base, "kind": "shape", "text": text, "label": label, "table": None, "box": box,
                        "font": font, "lineSpacing": _line_spacing(p0, lsts), "empty": not text.strip(),
                        "placeholder": bool(info and not text.strip()) or _is_placeholder_text(text)}
                if autofit is not None and (autofit.get("fontScale") or autofit.get("lnSpcReduction")):
                    slot["autofit"] = {k: autofit.get(k) for k in ("fontScale", "lnSpcReduction") if autofit.get(k)}
                slots.append(slot)
                refs[base] = {"kind": "shape", "el": el, "part": part, "slot": slot, "autofit": autofit}
                if len(paras) > 1:
                    for k, p in enumerate(paras):
                        pt = _para_text(p)
                        pid = f"{base}.p{k}"
                        ps = {"id": pid, "kind": "paragraph", "text": pt, "label": label, "table": None,
                              "box": box, "font": _font_of(ctx, p, lsts, fref_key, pt, autofit),
                              "lineSpacing": _line_spacing(p, lsts), "empty": not pt.strip(),
                              "placeholder": _is_placeholder_text(pt)}
                        slots.append(ps)
                        refs[pid] = {"kind": "para", "el": p, "part": part, "slot": ps, "autofit": autofit}
            else:
                tbl = el.find(".//a:tbl", _NS)
                widths = [_int(g.get("w")) for g in tbl.iterfind("a:tblGrid/a:gridCol", _NS)]
                rows = tbl.findall("a:tr", _NS)
                heights = [_int(tr.get("h")) for tr in rows]
                grid: dict[tuple[int, int], tuple[int, int]] = {}  # covered (r,c) -> anchor
                texts: dict[tuple[int, int], str] = {}
                cells = []
                for r, tr in enumerate(rows):
                    for c, tc in enumerate(tr.findall("a:tc", _NS)):
                        if tc.get("hMerge") in ("1", "true") or tc.get("vMerge") in ("1", "true"):
                            continue
                        rs, cs = max(1, _int(tc.get("rowSpan"), 1)), max(1, _int(tc.get("gridSpan"), 1))
                        for rr in range(r, r + rs):
                            for cc in range(c, c + cs):
                                grid[(rr, cc)] = (r, c)
                        texts[(r, c)] = _body_text(tc.find("a:txBody", _NS))
                        cells.append((r, c, rs, cs, tc))
                lsts = ctx.lst_styles([el], True)
                for r, c, rs, cs, tc in cells:
                    text = texts[(r, c)]
                    left = None
                    for cc in range(c - 1, -1, -1):
                        a = grid.get((r, cc))
                        if a and texts.get(a, "").strip():
                            left = texts[a]
                            break
                    head = None
                    if r > 0:
                        a = grid.get((0, c))
                        if a and a != (r, c) and 0 < len(texts.get(a, "").strip()) <= 30:
                            head = texts[a]
                    labs = [x for x in (_clip(left), _clip(head)) if x]
                    label = " / ".join(dict.fromkeys(labs)) or None
                    txBody = tc.find("a:txBody", _NS)
                    paras = txBody.findall("a:p", _NS) if txBody is not None else []
                    p0 = next((p for p in paras if p.find("a:r", _NS) is not None), paras[0] if paras else None)
                    tcpr = tc.find("a:tcPr", _NS)
                    mar = [_int(tcpr.get(k), d) if tcpr is not None else d
                           for k, d in (("marL", 91440), ("marR", 91440), ("marT", 45720), ("marB", 45720))]
                    box = {"widthMm": round(sum(widths[c:c + cs]) * gsx / _EMU_MM, 1),
                           "heightMm": round(sum(heights[r:r + rs]) / _EMU_MM, 1),
                           "marginsMm": [round(m / _EMU_MM, 2) for m in mar]}
                    cid = f"{base}.r{r}.c{c}"
                    font = _font_of(ctx, p0, lsts, None, text, None)
                    if font and _HANGUL_RE.search(text) and not font.get("ea"):
                        missing_ea += 1
                    slot = {"id": cid, "kind": "cell", "text": text, "label": label,
                            "table": {"index": tbl_index, "row": r, "col": c, "rowSpan": rs, "colSpan": cs},
                            "box": box, "font": font, "lineSpacing": _line_spacing(p0, lsts),
                            "empty": not text.strip(), "placeholder": _is_placeholder_text(text)}
                    slots.append(slot)
                    refs[cid] = {"kind": "cell", "el": tc, "part": part, "slot": slot, "autofit": None}
                    if len(paras) > 1:
                        for k, p in enumerate(paras):
                            pt = _para_text(p)
                            pid = f"{cid}.p{k}"
                            ps = dict(slot, id=pid, kind="paragraph", text=pt, empty=not pt.strip(),
                                      placeholder=_is_placeholder_text(pt),
                                      font=_font_of(ctx, p, lsts, None, pt, None),
                                      lineSpacing=_line_spacing(p, lsts))
                            slots.append(ps)
                            refs[pid] = {"kind": "para", "el": p, "part": part, "slot": ps, "autofit": None}
                tbl_index += 1
    if missing_ea:
        warnings.append(f"{missing_ea} Korean text slot(s) have no East-Asian typeface (no a:ea and theme ea/Hang "
                        "empty): Mac and Windows fall back to different Korean fonts")
    return slots, refs, warnings, slide_parts, slides_info


def _pptx_fonts(pkg: _Pkg) -> tuple[list[str], list[str]]:
    fonts: set[str] = set()
    warns: list[str] = []
    themes = {}
    for n in sorted(pkg.names):
        if n.startswith("ppt/theme/") and n.endswith(".xml"):
            themes[n] = _theme_fonts(pkg.xml(n))
    for n, tf in themes.items():
        for k in ("mj-lt", "mj-ea", "mn-lt", "mn-ea"):
            if tf.get(k):
                fonts.add(tf[k])
    for n in sorted(pkg.names):
        if not n.endswith(".xml") or not (n.startswith("ppt/slides/") or n.startswith("ppt/slideLayouts/")
                                          or n.startswith("ppt/slideMasters/") or n == "ppt/presentation.xml"):
            continue
        root = pkg.xml(n)
        for e in root.iter(_A + "latin", _A + "ea", _A + "cs"):
            tf = e.get("typeface")
            if tf and not tf.startswith("+"):
                fonts.add(tf)
    main_theme = themes.get("ppt/theme/theme1.xml") or {}
    if main_theme and not main_theme.get("mn-ea"):
        warns.append("theme minor font has neither an ea typeface nor a Hang script font")
    warns += _font_warnings(fonts)
    return sorted(fonts), warns


def _pptx_inspect(path: str) -> dict:
    pkg = _Pkg(path)
    slots, _refs, warns, _parts, slides = _pptx_scan(pkg)
    fonts, fwarns = _pptx_fonts(pkg)
    by_slide: dict[str, list[dict]] = {}
    for s in slots:
        by_slide.setdefault(s["id"].split(".", 1)[0], []).append(s)
    lines, size = [], 0
    for info in slides:
        phs = ", ".join(f"{p['type']}={p['id']}" for p in info["placeholders"])
        head = (f"## {info['id']} layout {info['layout']!r}" + (" (hidden)" if info["hidden"] else "")
                + (f" | placeholders: {phs}" if phs else ""))
        for line in [head] + [_outline_line(s) for s in by_slide.get(info["id"], [])]:
            if size + len(line) + 1 > _OUTLINE_CAP:
                lines.append("… (outline truncated)")
                break
            lines.append(line)
            size += len(line) + 1
        else:
            continue
        break
    return {"format": "pptx", "fonts": fonts, "slots": slots, "slides": slides, "outline": "\n".join(lines),
            "warnings": warns + fwarns}


def _clean_text(s: str) -> str:
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    return "".join(ch for ch in s if ch in "\n\t" or ord(ch) >= 0x20)


def _make_para(tmpl, text: str):
    p = copy.deepcopy(tmpl)
    rpr, _ = _first_rpr(tmpl)
    for ch in list(p):
        if _ln(ch) in ("r", "br", "fld"):
            p.remove(ch)
    if text != "":
        r = etree.Element(_A + "r")
        if rpr is not None:
            nr = copy.deepcopy(rpr)
            nr.tag = _A + "rPr"
            nr.attrib.pop("err", None)  # spell-check flag of the old text
            r.append(nr)
        etree.SubElement(r, _A + "t").text = text
        end = p.find("a:endParaRPr", _NS)
        if end is not None:
            end.addprevious(r)
        else:
            p.append(r)
    return p


def _ensure_txbody(sp):
    tb = sp.find("p:txBody", _NS)
    if tb is None:
        tb = etree.SubElement(sp, _P + "txBody")
        etree.SubElement(tb, _A + "bodyPr")
        etree.SubElement(tb, _A + "lstStyle")
        etree.SubElement(tb, _A + "p")
    if tb.find("a:p", _NS) is None:
        etree.SubElement(tb, _A + "p")
    return tb


def _lvl(p) -> int:
    ppr = p.find("a:pPr", _NS)
    return _int(ppr.get("lvl")) if ppr is not None else 0


def _build_paras(tmpl, pool: list, lines: list[str]) -> list:
    """New paragraphs for lines. Leading tabs mean "tmpl level + n": the first paragraph of the pool already at that
    level is cloned (keeps that level's own bullet/indent/run style); otherwise tmpl is cloned with a:pPr lvl set."""
    base = _lvl(tmpl)
    out = []
    for ln in lines:
        tabs = len(ln) - len(ln.lstrip("\t"))
        text = ln[tabs:]
        if not tabs:
            out.append(_make_para(tmpl, text))
            continue
        want = min(base + tabs, 8)
        at = [p for p in pool if _lvl(p) == want]
        src = next((p for p in at if p.find("a:r", _NS) is not None), at[0] if at else None)
        if src is not None:
            out.append(_make_para(src, text))
            continue
        p = _make_para(tmpl, text)
        ppr = p.find("a:pPr", _NS)
        if ppr is None:
            ppr = etree.Element(_A + "pPr")
            p.insert(0, ppr)
        ppr.set("lvl", str(want))
        if ppr.get("marL") is not None:  # explicit indent would pin the new level to the template's position:
            ppr.set("marL", str(_int(ppr.get("marL")) + 457200 * tabs))  # shift 0.5" per level, keep hanging indent
        out.append(p)
    return out


def _pptx_set_body(txBody, lines: list[str]):
    paras = txBody.findall("a:p", _NS)
    tmpl = next((p for p in paras if p.find("a:r", _NS) is not None), paras[0])
    new = _build_paras(tmpl, paras, lines)
    anchor = paras[0]
    for np_ in new:
        anchor.addprevious(np_)
    for p in paras:
        txBody.remove(p)


def _alive(el, root) -> bool:
    while el is not None:
        if el is root:
            return True
        el = el.getparent()
    return False


def _cell_body(tc):
    tb = tc.find("a:txBody", _NS)
    if tb is None:
        tb = etree.Element(_A + "txBody")
        etree.SubElement(tb, _A + "bodyPr")
        etree.SubElement(tb, _A + "lstStyle")
        etree.SubElement(tb, _A + "p")
        tcpr = tc.find("a:tcPr", _NS)
        (tcpr.addprevious(tb) if tcpr is not None else tc.insert(0, tb))
    return tb


def _apply_set(kind: str, el, lines: list[str]):
    """set semantics for a shape (p:sp), table cell (a:tc) or paragraph (a:p). Returns the replacement of a
    paragraph target (so later edits on its id hit the new first paragraph), else None."""
    if kind == "shape":
        _pptx_set_body(_ensure_txbody(el), lines)
    elif kind == "cell":
        _pptx_set_body(_cell_body(el), lines)
    else:
        new = _build_paras(el, el.getparent().findall("a:p", _NS), lines)
        for np_ in reversed(new):
            el.addnext(np_)
        el.getparent().remove(el)
        return new[0]
    return None


def _plain(lines: list[str]) -> list[str]:
    return [ln.lstrip("\t") for ln in lines if ln.strip()]


_P14 = "{http://schemas.microsoft.com/office/powerpoint/2010/main}"
_RELTAG = "{%s}Relationship" % _NS["rel"]
_CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
_SLIDE_CT = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"
_SLIDE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"
_CLONE_DROP = ("/notesSlide", "/comments")  # not carried over to a duplicated slide
_CLONE_REFUSE = ("/chart", "/chartEx", "/diagramData", "/diagramLayout", "/diagramQuickStyle", "/diagramColors",
                 "/diagramDrawing", "/oleObject", "/package")  # parts owned by one slide; sharing them corrupts


def _rels_path(part: str) -> str:
    d, b = posixpath.split(part)
    return posixpath.join(d, "_rels", b + ".rels")


def _slide_target(root, key: str):
    """(kind, element) of 'sp5' / 'sp7.r1.c2' / 'sp5.p1' (optionally prefixed 's3.') inside one slide tree."""
    m = re.fullmatch(r"(?:s\d+\.)?sp(\d+)(?:\.r(\d+)\.c(\d+))?(?:\.p(\d+))?", key.strip())
    if not m:
        raise ValueError(f"bad shape key {key!r} (expected 'sp5', 'sp7.r1.c2' or 'sp5.p1')")
    cnv = next((c for c in root.iter(_P + "cNvPr") if c.get("id") == m.group(1)), None)
    if cnv is None:
        raise ValueError(f"no shape with id {m.group(1)} on the slide")
    shape = cnv.getparent().getparent()
    if m.group(2) is not None:
        tbl = shape.find(".//a:tbl", _NS)
        rows = tbl.findall("a:tr", _NS) if tbl is not None else []
        r, c = int(m.group(2)), int(m.group(3))
        if r >= len(rows) or c >= len(rows[r].findall("a:tc", _NS)):
            raise ValueError(f"no table cell {key!r}")
        kind, el = "cell", rows[r].findall("a:tc", _NS)[c]
    elif _ln(shape) == "sp":
        kind, el = "shape", shape
    else:
        raise ValueError(f"shape {m.group(1)} holds no text body")
    if m.group(4) is not None:
        body = _ensure_txbody(el) if kind == "shape" else _cell_body(el)
        paras = body.findall("a:p", _NS)
        k = int(m.group(4))
        if k >= len(paras):
            raise ValueError(f"no paragraph {key!r}")
        kind, el = "para", paras[k]
    return kind, el


class _Deck:
    """Slide list edits (add_slide / delete_slide) on presentation.xml, its rels, [Content_Types].xml, app.xml."""

    def __init__(self, pkg: _Pkg, slide_parts: list[str]):
        self.pkg = pkg
        self.pres_part = "ppt/presentation.xml" if "ppt/presentation.xml" in pkg.names else (
            pkg.rel_by_type("", "/officeDocument"))
        self.pres = pkg.xml(self.pres_part)
        self.prels_part = _rels_path(self.pres_part)
        self.prels = pkg.xml(self.prels_part)
        self.ct = pkg.xml("[Content_Types].xml")
        self.orig = slide_parts
        self.new: dict[str, dict] = {}
        self.deleted: set[str] = set()
        self.removed: set[str] = set()
        self.anchor_last: dict[str, str] = {}
        self.notes_removed = 0
        self.structural = False

    def root(self, part: str):
        return self.new[part]["root"] if part in self.new else self.pkg.xml(part)

    def _target(self, rel) -> str:
        return posixpath.normpath(posixpath.join(posixpath.dirname(self.pres_part), rel.get("Target", "")))

    def rid_of(self, part: str) -> str | None:
        return next((r.get("Id") for r in self.prels if self._target(r) == part), None)

    def current(self) -> list[str]:
        by_id = {r.get("Id"): self._target(r) for r in self.prels}
        return [p for s in self.pres.iterfind("p:sldIdLst/p:sldId", _NS) if (p := by_id.get(s.get(_R + "id")))]

    def resolve(self, sid) -> str:
        m = re.fullmatch(r"s(\d+)", str(sid or "").strip())
        if not m or not 1 <= int(m.group(1)) <= len(self.orig):
            raise ValueError(f"unknown slide id {sid!r} (original ids s1..s{len(self.orig)})")
        part = self.orig[int(m.group(1)) - 1]
        if part in self.deleted:
            raise ValueError(f"slide {sid} was deleted by an earlier edit")
        return part

    def _sld_el(self, part: str):
        rid = self.rid_of(part)
        return next(s for s in self.pres.iterfind("p:sldIdLst/p:sldId", _NS) if s.get(_R + "id") == rid)

    def add(self, like_sid, after_sid) -> str:
        pkg = self.pkg
        like = self.resolve(like_sid)
        after = "end" if after_sid == "end" else self.resolve(after_sid or like_sid)
        rels_root = copy.deepcopy(pkg.xml(_rels_path(like))) if _rels_path(like) in pkg.names else etree.Element(
            "{%s}Relationships" % _NS["rel"], nsmap={None: _NS["rel"]})
        for r in list(rels_root):
            typ = r.get("Type", "")
            if typ.endswith(_CLONE_REFUSE):
                raise ValueError(f"slide {like_sid} contains a chart/SmartArt/OLE object ({typ.rsplit('/', 1)[-1]}); "
                                 "duplicate a slide without one")
            if typ.endswith(_CLONE_DROP):
                rels_root.remove(r)
        nums = [int(m.group(1)) for n in list(pkg.names) + list(self.new)
                if (m := re.fullmatch(r"ppt/slides/slide(\d+)\.xml", n))]
        part = f"ppt/slides/slide{max(nums, default=0) + 1}.xml"
        root = copy.deepcopy(self.root(like))
        for cid in root.iter(_P14 + "creationId"):  # per-slide id PowerPoint uses to track slides
            cid.set("val", str(random.randint(1, 2**31 - 1)))
        self.new[part] = {"root": root, "rels": rels_root, "like": like}
        # presentation.xml.rels
        rnums = [int(m.group(1)) for r in self.prels if (m := re.fullmatch(r"rId(\d+)", r.get("Id", "")))]
        rid = f"rId{max(rnums, default=0) + 1}"
        like_rel = next(r for r in self.prels if self._target(r) == like)
        rel = etree.SubElement(self.prels, _RELTAG)
        rel.set("Id", rid)
        rel.set("Type", like_rel.get("Type", _SLIDE_REL))
        rel.set("Target", posixpath.relpath(part, posixpath.dirname(self.pres_part)))
        # sldIdLst (+ p14 sections, which must list every slide)
        lst = self.pres.find("p:sldIdLst", _NS)
        new_id = str(max([_int(s.get("id")) for s in lst] + [255]) + 1)
        el = etree.Element(_P + "sldId")
        el.set("id", new_id)
        el.set(_R + "id", rid)
        sections = list(self.pres.iter(_P14 + "sldId"))
        if after == "end":
            lst.append(el)
            anchor_id = sections[-1].get("id") if sections else None
        else:
            anchor = self._sld_el(self.anchor_last.get(after, after))
            anchor.addnext(el)
            anchor_id = anchor.get("id")
            self.anchor_last[after] = part
        sec = next((s for s in sections if s.get("id") == anchor_id), None)
        if sec is not None:
            ns = etree.Element(_P14 + "sldId")
            ns.set("id", new_id)
            sec.addnext(ns)
        # [Content_Types].xml
        ov = next((o for o in self.ct.iter(_CT + "Override") if o.get("PartName") == "/" + like), None)
        o = etree.SubElement(self.ct, _CT + "Override")
        o.set("PartName", "/" + part)
        o.set("ContentType", ov.get("ContentType") if ov is not None else _SLIDE_CT)
        self.structural = True
        return part

    def _incoming(self, part: str, skip: set[str]) -> list[str]:
        """Parts (besides the rels files in skip) whose relationships target part."""
        src = []
        for n in self.pkg.names:
            if not n.endswith(".rels") or n in skip or n in self.removed:
                continue
            owner = posixpath.join(posixpath.dirname(posixpath.dirname(n)), posixpath.basename(n)[:-5])
            if any(tgt == part for _i, _t, tgt in self.pkg.rels(owner)):
                src.append(owner)
        for p, d in self.new.items():
            if any(posixpath.normpath(posixpath.join(posixpath.dirname(p), r.get("Target", ""))) == part
                   for r in d["rels"] if r.get("TargetMode") != "External"):
                src.append(p)
        return src

    def _drop_override(self, part: str):
        for o in list(self.ct.iter(_CT + "Override")):
            if o.get("PartName") == "/" + part:
                o.getparent().remove(o)

    def delete(self, sid) -> tuple[str, list[str]]:
        part = self.resolve(sid)
        lst = self.pres.find("p:sldIdLst", _NS)
        if len(lst.findall("p:sldId", _NS)) <= 1:
            raise ValueError("refusing to delete the last slide")
        el = self._sld_el(part)
        for s in list(self.pres.iter(_P14 + "sldId")):
            if s.get("id") == el.get("id"):
                s.getparent().remove(s)
        lst.remove(el)
        self.deleted.add(part)
        self.structural = True
        rid = self.rid_of(part)
        notes = self.pkg.rel_by_type(part, "/notesSlide")
        skip = {self.prels_part, _rels_path(part)} | ({_rels_path(notes)} if notes else set())
        users = self._incoming(part, skip)
        if any(s.get(_R + "id") == rid for s in self.pres.iterfind("p:custShowLst//p:sld", _NS)):
            users.append("custom show")
        if users:
            return part, [f"slide part {part} is still referenced by {sorted(set(users))}: removed from the slide "
                          "list only, part kept"]
        for r in list(self.prels):
            if r.get("Id") == rid:
                self.prels.remove(r)
        gone = [part, _rels_path(part)]
        if notes and not self._incoming(notes, skip):
            gone += [notes, _rels_path(notes)]
            self.notes_removed += 1
        for g in gone:
            if g in self.pkg.names:
                self.removed.add(g)
                self._drop_override(g)
        return part, []

    def changed(self) -> dict[str, bytes | None]:
        if not self.structural:
            return {}
        pkg = self.pkg
        out: dict[str, bytes | None] = {g: None for g in self.removed}
        for name, root in ((self.pres_part, self.pres), (self.prels_part, self.prels),
                           ("[Content_Types].xml", self.ct)):
            out[name] = _serialize(pkg.raw(name), root)
        if "docProps/app.xml" in pkg.names:
            app = pkg.xml("docProps/app.xml")
            for e in app:
                if _ln(e) == "Slides":
                    e.text = str(len(self.current()))
                elif _ln(e) == "Notes" and self.notes_removed:
                    e.text = str(max(0, _int(e.text) - self.notes_removed))
            out["docProps/app.xml"] = _serialize(pkg.raw("docProps/app.xml"), app)
        for part, d in self.new.items():
            like = d["like"]
            out[part] = _serialize(pkg.raw(like), d["root"])
            lr = _rels_path(like)
            out[_rels_path(part)] = (_serialize(pkg.raw(lr), d["rels"]) if lr in pkg.names else
                                     b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
                                     + etree.tostring(d["rels"], encoding="UTF-8"))
        return out


def _slide_lines(root) -> set[str]:
    return set("\n".join(_body_text(b) for b in root.iter(_P + "txBody", _A + "txBody")).split("\n"))


def _pptx_fill(path: str, out: str, edits: list[dict]) -> dict:
    pkg = _Pkg(path)
    slots, refs, _w, slide_parts, _info = _pptx_scan(pkg)
    deck = _Deck(pkg, slide_parts)
    applied, failed = [], []
    added_entries: list[tuple[dict, str]] = []
    dirty: set[str] = set()
    expect: list[str] = []
    for e in edits:
        op = e.get("op")
        try:
            if op == "replace":
                find, rep = e.get("find") or "", e.get("replace", "")
                if not find:
                    raise ValueError("replace needs a non-empty 'find'")
                rep = _clean_text(rep)
                cnt = 0
                for part in deck.current():
                    for t in deck.root(part).iter(_A + "t"):
                        if t.text and find in t.text:
                            cnt += t.text.count(find)
                            t.text = t.text.replace(find, rep)
                            dirty.add(part)
                if not cnt:
                    raise ValueError(f"replace: {find!r} not found")
                applied.append({"id": None, "op": op, "lines": [rep], "font": None, "box": None,
                                "lineSpacing": None, "count": cnt})
                expect = [t.replace(find, rep) for t in expect]
                continue
            if op == "add_slide":
                sets = e.get("set") or {}
                if not isinstance(sets, dict):
                    raise ValueError("add_slide 'set' must map shape ids to text")
                part = deck.add(e.get("like"), e.get("after"))
                root = deck.new[part]["root"]
                lines_all: list[str] = []
                for key, text in sets.items():
                    lines = _clean_text(str(text)).split("\n")
                    kind, el = _slide_target(root, key)
                    _apply_set(kind, el, lines)
                    lines_all += lines
                expect += _plain(lines_all)
                entry = {"id": None, "op": op, "like": e.get("like"), "lines": lines_all, "font": None,
                         "box": None, "lineSpacing": None,
                         "notes": ["speaker notes and comments of the source slide are not copied; pictures/media "
                                   "are shared with the source slide"]}
                applied.append(entry)
                added_entries.append((entry, part))
                continue
            if op == "delete_slide":
                part, notes = deck.delete(e.get("id"))
                gone = _slide_lines(deck.root(part))
                expect = [t for t in expect if t not in gone]
                entry = {"id": e.get("id"), "op": op, "lines": [], "font": None, "box": None, "lineSpacing": None}
                if notes:
                    entry["notes"] = notes
                applied.append(entry)
                continue
            ref = refs.get(e.get("id", ""))
            if ref is None:
                raise ValueError(f"unknown id {e.get('id')!r}")
            if ref["part"] in deck.deleted:
                raise ValueError("its slide was deleted by an earlier edit")
            root = pkg.xml(ref["part"])
            el = ref["el"]
            if not _alive(el, root):
                raise ValueError("target was removed by an earlier edit")
            notes = []
            af = ref.get("autofit")
            if af is not None and (af.get("fontScale") or af.get("lnSpcReduction")):
                notes.append("bodyPr normAutofit fontScale=%s lnSpcReduction=%s left unchanged: PowerPoint "
                             "recomputes shrink-on-overflow on edit; LibreOffice/viewers may show the stale scale"
                             % (af.get("fontScale"), af.get("lnSpcReduction")))
            if op == "set":
                lines = _clean_text(str(e.get("text", ""))).split("\n")
                first = _apply_set(ref["kind"], el, lines)
                if first is not None:
                    for v in refs.values():
                        if v["el"] is el:
                            v["el"] = first
            elif op == "insert_after":
                lines = _clean_text(str(e.get("text", ""))).split("\n")
                like_id = e.get("like") or e.get("id")
                like = refs.get(like_id)
                if like is None:
                    raise ValueError(f"unknown like id {like_id!r}")
                if ref["kind"] == "para":
                    after = el
                else:
                    tb = el.find("p:txBody", _NS) if ref["kind"] == "shape" else el.find("a:txBody", _NS)
                    if tb is None or tb.find("a:p", _NS) is None:
                        raise ValueError("insert_after target has no paragraphs")
                    after = tb.findall("a:p", _NS)[-1]
                like_el = like["el"]
                if like["kind"] != "para":
                    tb = like_el.find("p:txBody", _NS) if like["kind"] == "shape" else like_el.find("a:txBody", _NS)
                    like_el = tb.find("a:p", _NS) if tb is not None else None
                if like_el is None:
                    raise ValueError("like target has no paragraph")
                new = _build_paras(like_el, like_el.getparent().findall("a:p", _NS), lines)
                for np_ in reversed(new):
                    after.addnext(np_)
            elif op == "delete":
                if ref["kind"] != "para":
                    raise ValueError("delete only accepts paragraph ids (…p{k})")
                parent = el.getparent()
                if len(parent.findall("a:p", _NS)) <= 1:
                    raise ValueError("refusing to delete the last paragraph of a shape/cell")
                gone = _para_text(el)
                if gone in expect:  # text set by an earlier edit and deleted again
                    expect.remove(gone)
                parent.remove(el)
                lines = []
            else:
                raise ValueError(f"unsupported op {op!r}")
            dirty.add(ref["part"])
            slot = ref["slot"]
            expect += _plain(lines)
            entry = {"id": e.get("id"), "op": op, "lines": lines, "font": slot.get("font"), "box": slot.get("box"),
                     "lineSpacing": slot.get("lineSpacing")}
            if notes:
                entry["notes"] = notes
            applied.append(entry)
        except Exception as ex:  # noqa: BLE001 - reported per edit
            failed.append({"edit": e, "error": str(ex)})

    verify = {"reopened": False, "textsFound": False, "untouchedIdentical": False, "notes": []}
    if failed:
        verify["notes"].append("not written: some edits failed")
        return {"ok": False, "applied": applied, "failed": failed, "verify": verify}
    order = deck.current()
    for entry, part in added_entries:
        entry["id"] = f"s{order.index(part) + 1}"
    changed: dict[str, bytes | None] = {p: _serialize(pkg.raw(p), pkg.xml(p)) for p in dirty
                                        if p not in deck.deleted and p not in deck.new}
    changed.update(deck.changed())
    return _finish(pkg, out, changed, applied, failed, verify,
                   lambda tmp: _pptx_verify(tmp, expect, [_slide_fp(deck.root(p)) for p in order]))


def _slide_fp(root) -> str:
    """Order fingerprint of a slide tree (python-pptx renames slide parts on load, so names can't be compared)."""
    return "|".join(c.get("id", "") for c in root.iter(_P + "cNvPr")) + "\x1f" + "\x1f".join(
        t.text or "" for t in root.iter(_A + "t"))


def _pptx_verify(tmp: str, expect: list[str], order_fp: list[str]) -> tuple[bool, bool, list[str]]:
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    prs = Presentation(tmp)
    chunks: list[str] = []

    def walk(shapes):
        for sh in shapes:
            if sh.shape_type == MSO_SHAPE_TYPE.GROUP:
                walk(sh.shapes)
                continue
            if getattr(sh, "has_text_frame", False):
                chunks.append(sh.text_frame.text)
            if getattr(sh, "has_table", False):
                for row in sh.table.rows:
                    for cell in row.cells:
                        chunks.append(cell.text_frame.text)

    for sl in prs.slides:
        walk(sl.shapes)
    blob = "\n".join(chunks).replace("\v", "\n")
    missing = [t for t in expect if t not in blob]
    same = [_slide_fp(sl._element) for sl in prs.slides] == order_fp
    notes = [f"python-pptx reopened {len(prs.slides)} slides" + (
        " in the expected order" if same else f"; slide count/order differs from the edits ({len(order_fp)})")]
    if missing:
        notes.append(f"missing texts: {missing[:5]}")
    return same, not missing, notes


def _finish(pkg: _Pkg, out: str, changed: dict[str, bytes], applied, failed, verify, verifier) -> dict:
    out_dir = os.path.dirname(os.path.abspath(out)) or "."
    tmp = os.path.join(out_dir, f".{os.getpid()}.tmp.{os.path.basename(out)}")
    if os.path.abspath(out) == os.path.abspath(pkg.path):
        verify["notes"].append("refusing to overwrite the source file")
        return {"ok": False, "applied": applied, "failed": failed, "verify": verify}
    try:
        _write_pkg(pkg.z, tmp, changed)
        same, msg = _compare_pkg(pkg.z, tmp, changed)
        verify["untouchedIdentical"] = same
        verify["notes"].append(msg)
        try:
            reopened, found, notes = verifier(tmp)
        except Exception as ex:  # noqa: BLE001
            reopened, found, notes = False, False, [f"independent reader failed: {ex}"]
        verify["reopened"], verify["textsFound"] = reopened, found
        verify["notes"] += notes
        ok = same and reopened and found
        if ok:
            os.replace(tmp, out)
        else:
            verify["notes"].append("output not written (verification failed)")
        return {"ok": ok, "applied": applied, "failed": failed, "verify": verify}
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# ============================================================================================================ XLSX
_CELL_RE = re.compile(r"^\$?([A-Za-z]{1,3})\$?(\d{1,7})$")


def _col_num(letters: str) -> int:
    n = 0
    for ch in letters.upper():
        n = n * 26 + ord(ch) - 64
    return n


def _col_letters(n: int) -> str:
    s = ""
    while n:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def _split_addr(addr: str) -> tuple[int, int]:
    m = _CELL_RE.match(addr)
    if not m:
        raise ValueError(f"bad cell address {addr!r}")
    return int(m.group(2)), _col_num(m.group(1))


def _parse_range(ref: str):
    a, _, b = ref.partition(":")
    r1, c1 = _split_addr(a)
    r2, c2 = _split_addr(b) if b else (r1, c1)
    return min(r1, r2), min(c1, c2), max(r1, r2), max(c1, c2)


def _si_text(si) -> str:
    return "".join(t.text or "" for t in si.iter(_X + "t") if _ln(t.getparent()) != "rPh")


_BUILTIN_DATE = set(range(14, 23)) | set(range(27, 37)) | set(range(45, 48)) | set(range(50, 59))


def _is_date_code(code: str) -> bool:
    c = re.sub(r'"[^"]*"|\[[^\]]*\]|\\.', "", code or "").lower()
    return bool(re.search(r"[ymd]", c)) and "general" not in c


class _Book:
    def __init__(self, pkg: _Pkg):
        self.pkg = pkg
        wb_part = pkg.rel_by_type("", "/officeDocument") or "xl/workbook.xml"
        self.wb_part = wb_part
        wb = pkg.xml(wb_part)
        rmap = {rid: tgt for rid, _t, tgt in pkg.rels(wb_part)}
        self.sheets = []  # (name, part, state)
        for s in wb.iterfind("x:sheets/x:sheet", _NS):
            tgt = rmap.get(s.get(_R + "id"))
            if tgt and tgt in pkg.names:
                self.sheets.append((s.get("name"), tgt, s.get("state", "visible")))
        pr = wb.find("x:workbookPr", _NS)
        self.date1904 = pr is not None and pr.get("date1904") in ("1", "true")
        self.sst_part = pkg.rel_by_type(wb_part, "/sharedStrings")
        self.styles_part = pkg.rel_by_type(wb_part, "/styles")
        self.theme_part = pkg.rel_by_type(wb_part, "/theme")
        self.sst: list[str] = []
        self.sst_rich: list[bool] = []
        if self.sst_part:
            for si in pkg.xml(self.sst_part).iterfind("x:si", _NS):
                self.sst.append(_si_text(si))
                self.sst_rich.append(si.find("x:r", _NS) is not None)
        self.xf: list[dict] = []
        self.fonts: list[dict] = []
        numfmts: dict[int, str] = {}
        if self.styles_part:
            st = pkg.xml(self.styles_part)
            for nf in st.iterfind("x:numFmts/x:numFmt", _NS):
                numfmts[_int(nf.get("numFmtId"))] = nf.get("formatCode", "")
            for f in st.iterfind("x:fonts/x:font", _NS):
                name = f.find("x:name", _NS)
                sz = f.find("x:sz", _NS)
                b = f.find("x:b", _NS)
                self.fonts.append({"name": name.get("val") if name is not None else None,
                                   "sizePt": float(sz.get("val")) if sz is not None else 11.0,
                                   "bold": b is not None and b.get("val", "1") not in ("0", "false")})
            for x in st.iterfind("x:cellXfs/x:xf", _NS):
                al = x.find("x:alignment", _NS)
                nid = _int(x.get("numFmtId"))
                code = numfmts.get(nid, "")
                self.xf.append({"fontId": _int(x.get("fontId")), "numFmtId": nid, "numFmt": code,
                                "date": nid in _BUILTIN_DATE or (nid >= 164 and _is_date_code(code)),
                                "text": nid == 49 or code == "@",
                                "wrap": al is not None and al.get("wrapText") in ("1", "true"),
                                "locked": not (x.find("x:protection", _NS) is not None and x.find(
                                    "x:protection", _NS).get("locked") in ("0", "false"))})

    def style(self, s) -> dict:
        i = _int(s)
        return self.xf[i] if 0 <= i < len(self.xf) else {"fontId": 0, "numFmtId": 0, "numFmt": "", "date": False,
                                                          "text": False, "wrap": False, "locked": True}

    def font(self, s) -> dict | None:
        st = self.style(s)
        f = self.fonts[st["fontId"]] if 0 <= st["fontId"] < len(self.fonts) else None
        if f is None:
            return None
        return {"name": f["name"], "sizePt": f["sizePt"], "bold": f["bold"], "ratio": 100, "spacing": 0,
                "wrap": st["wrap"]}


def _width_mm(w: float) -> float:
    px = int(((256 * w + int(128 / 7)) / 256) * 7)
    return px * 25.4 / 96


def _scan_sheet(book: _Book, part: str) -> dict:
    data = book.pkg.raw(part)
    cells: dict[tuple[int, int], dict] = {}
    empties: list[tuple[int, int, str]] = []
    cols: list[tuple[int, int, float, bool]] = []
    row_ht: dict[int, float] = {}
    hidden_rows: set[int] = set()
    merges: list[tuple[int, int, int, int]] = []
    fmt = {"defaultColWidth": None, "baseColWidth": 8, "defaultRowHeight": 15.0}
    last_val_row = 0
    protected = False
    tags = (_X + "row", _X + "col", _X + "mergeCell", _X + "sheetFormatPr", _X + "sheetProtection")
    for _ev, el in etree.iterparse(io.BytesIO(data), events=("end",), tag=tags, huge_tree=True,
                                   resolve_entities=False):
        n = _ln(el)
        if n == "row":
            r = _int(el.get("r"))
            if el.get("ht"):
                row_ht[r] = float(el.get("ht"))
            if el.get("hidden") in ("1", "true"):
                hidden_rows.add(r)
            col_auto = 0
            for c in el.iterfind("x:c", _NS):
                ref = c.get("r")
                if ref:
                    rr, cc = _split_addr(ref)
                else:
                    rr, cc = r, col_auto + 1
                col_auto = cc
                t = c.get("t", "n")
                f = c.find("x:f", _NS)
                v = c.find("x:v", _NS)
                s = c.get("s", "0")
                if t == "inlineStr":
                    isel = c.find("x:is", _NS)
                    val = _si_text(isel) if isel is not None else ""
                    kind = "string"
                elif t == "s" and v is not None:
                    i = _int(v.text, -1)
                    val = book.sst[i] if 0 <= i < len(book.sst) else ""
                    kind = "string"
                elif v is not None and v.text is not None:
                    val, kind = v.text, {"b": "bool", "e": "error", "str": "string", "d": "date"}.get(t, "number")
                else:
                    val, kind = None, "empty"
                if f is not None:
                    cells[(rr, cc)] = {"s": s, "val": val or "", "kind": "formula",
                                       "formula": "=" + (f.text or "") if f.text else "(shared formula)"}
                    last_val_row = max(last_val_row, rr)
                elif kind != "empty":
                    cells[(rr, cc)] = {"s": s, "val": val, "kind": kind,
                                       "rich": t == "s" and book.sst_rich[_int(v.text)] if t == "s" else False}
                    last_val_row = max(last_val_row, rr)
                elif s != "0" and rr <= last_val_row + 30:
                    empties.append((rr, cc, s))
            el.clear()
            while el.getprevious() is not None:
                del el.getparent()[0]
        elif n == "col":
            cols.append((_int(el.get("min")), _int(el.get("max")),
                         float(el.get("width")) if el.get("width") else -1.0,
                         el.get("hidden") in ("1", "true")))
        elif n == "mergeCell":
            try:
                merges.append(_parse_range(el.get("ref", "")))
            except ValueError:
                pass
        elif n == "sheetProtection":
            protected = el.get("sheet") in ("1", "true")
        elif n == "sheetFormatPr":
            if el.get("defaultColWidth"):
                fmt["defaultColWidth"] = float(el.get("defaultColWidth"))
            fmt["baseColWidth"] = _int(el.get("baseColWidth"), 8)
            if el.get("defaultRowHeight"):
                fmt["defaultRowHeight"] = float(el.get("defaultRowHeight"))
    return {"cells": cells, "empties": empties, "cols": cols, "row_ht": row_ht, "hidden_rows": hidden_rows,
            "merges": merges, "fmt": fmt, "protected": protected}


def _xlsx_sheet_slots(book: _Book, si: int, name: str, sh: dict) -> list[dict]:
    cells = sh["cells"]
    anchor: dict[tuple[int, int], tuple[int, int]] = {}
    span: dict[tuple[int, int], tuple[int, int]] = {}
    for r1, c1, r2, c2 in sh["merges"]:
        span[(r1, c1)] = (r2 - r1 + 1, c2 - c1 + 1)
        if (r2 - r1 + 1) * (c2 - c1 + 1) <= 20000:
            for r in range(r1, r2 + 1):
                for c in range(c1, c2 + 1):
                    if (r, c) != (r1, c1):
                        anchor[(r, c)] = (r1, c1)
    strings = {k: v["val"] for k, v in cells.items() if v["kind"] == "string" and v["val"] and v["val"].strip()}
    hidden_cols: set[int] = set()
    widths: dict[int, float] = {}
    for mn, mx, w, hid in sh["cols"]:
        for c in range(mn, min(mx, 16384) + 1):
            if mx - mn > 2000 and c > mn + 200:
                break
            if hid:
                hidden_cols.add(c)
            if w >= 0:
                widths[c] = w
    fmt = sh["fmt"]
    dcw = fmt["defaultColWidth"] or fmt["baseColWidth"] + 0.71

    def string_at(r, c):
        k = anchor.get((r, c), (r, c))
        t = strings.get(k)
        return (t, cells[k]["s"]) if t else (None, None)

    def styled_apart(coords, own_s):
        """(nearest string cell styled differently from the target, nearest string cell, topmost string cell of
        the contiguous occupied run). Data cells of a table share the target's style; header/label cells
        usually do not."""
        first = top = None
        run = True
        for rr, cc in coords:
            k = anchor.get((rr, cc), (rr, cc))
            t, s = string_at(rr, cc)
            if k not in cells:
                run = False
            if not t:
                continue
            if s != own_s:
                return t, first, top
            first = first or t
            if run:
                top = t
        return None, first, top

    def label(r, c, own_s):
        me = anchor.get((r, c), (r, c))
        left, left_any, _ = styled_apart(((r, cc) for cc in range(c - 1, max(0, c - 30), -1)), own_s)
        head, _, head_top = styled_apart(((rr, c) for rr in range(r - 1, max(0, r - 200), -1)
                                          if anchor.get((rr, c), (rr, c)) != me), own_s)
        head = head or head_top
        left = left or (None if head else left_any)
        labs = [x for x in (_clip(left), _clip(head)) if x]
        return " / ".join(dict.fromkeys(labs)) or None

    max_val_col = max((c for (_r, c) in cells), default=0)
    cand: dict[tuple[int, int], tuple[str, dict | None]] = {}
    for k, v in cells.items():
        if k not in anchor:
            cand[k] = (v["s"], v)
    for r, c, s in sh["empties"]:
        if (r, c) in anchor or (r, c) in cand or r in sh["hidden_rows"] or c in hidden_cols:
            continue
        if c > max_val_col + 2:
            continue
        cand[(r, c)] = (s, None)
    out = []
    for (r, c) in sorted(cand):
        s, v = cand[(r, c)]
        lab = label(r, c, s)
        if v is None and not lab:
            continue
        rs, cs = span.get((r, c), (1, 1))
        wmm = sum(_width_mm(widths.get(cc, dcw)) for cc in range(c, c + cs) if cc not in hidden_cols)
        hmm = sum(sh["row_ht"].get(rr, fmt["defaultRowHeight"]) * 25.4 / 72 for rr in range(r, r + rs)
                  if rr not in sh["hidden_rows"])
        st = book.style(s)
        text = "" if v is None else (v["val"] if v["kind"] != "formula" else (v["val"] or ""))
        vtype = "empty" if v is None else v["kind"]
        if vtype == "number" and st["date"]:
            try:
                base = _dt.date(1904, 1, 1) if book.date1904 else _dt.date(1899, 12, 30)
                text = (base + _dt.timedelta(days=int(float(text)))).isoformat()
                vtype = "date"
            except (ValueError, OverflowError):
                pass
        slot = {"id": f"{name}!{_col_letters(c)}{r}", "kind": "cell", "text": text, "label": lab,
                "table": {"index": si, "row": r, "col": c, "rowSpan": rs, "colSpan": cs},
                "box": {"widthMm": round(wmm, 1), "heightMm": round(hmm, 1), "marginsMm": [0.5, 0.5, 0.0, 0.0]},
                "font": book.font(s), "lineSpacing": None, "empty": not text.strip(),
                "placeholder": (v is None or v["kind"] == "string") and _is_placeholder_text(text),
                "valueType": vtype}
        if v is not None and v["kind"] == "formula":
            slot["formula"] = v["formula"]
            slot["readOnly"] = True
        if st["numFmt"] or st["numFmtId"]:
            slot["numFmt"] = st["numFmt"] or f"builtin:{st['numFmtId']}"
        if v is not None and v.get("rich"):
            slot["richText"] = True
        if book.sheets[si][2] != "visible":
            slot["hiddenSheet"] = True
        if r in sh["hidden_rows"] or c in hidden_cols:
            slot["hidden"] = True
        if sh["protected"] and st["locked"]:
            slot["locked"] = True  # sheet is protected and this cell is locked: fill refuses it like Excel would
        out.append(slot)
    return out


def _xlsx_fonts(book: _Book) -> list[str]:
    fonts = {f["name"] for f in book.fonts if f["name"]}
    if book.sst_part:
        for e in book.pkg.xml(book.sst_part).iter(_X + "rFont"):
            if e.get("val"):
                fonts.add(e.get("val"))
    if book.theme_part:
        tf = _theme_fonts(book.pkg.xml(book.theme_part))
        for k in ("mj-lt", "mj-ea", "mn-lt", "mn-ea"):
            if tf.get(k):
                fonts.add(tf[k])
    return sorted(fonts)


def _water_fill(sizes: list[int], budget: int) -> list[int]:
    """Split budget over groups so that small groups get everything and large ones share the rest equally."""
    alloc = [0] * len(sizes)
    left = budget
    order = sorted(range(len(sizes)), key=lambda i: sizes[i])
    for k, i in enumerate(order):
        alloc[i] = min(sizes[i], left // (len(sizes) - k))
        left -= alloc[i]
    return alloc


def _xlsx_inspect(path: str) -> dict:
    pkg = _Pkg(path)
    book = _Book(pkg)
    per_sheet: list[list[dict]] = []
    warns: list[str] = []
    for si, (name, part, _state) in enumerate(book.sheets):
        per_sheet.append(_xlsx_sheet_slots(book, si, name, _scan_sheet(book, part)))
    total = sum(len(g) for g in per_sheet)
    if total > _XLSX_SLOT_CAP:
        caps = _water_fill([len(g) for g in per_sheet], _XLSX_SLOT_CAP)
        per_sheet = [g[:n] for g, n in zip(per_sheet, caps)]
        warns.append(f"{total} cell slots; listing the first {_XLSX_SLOT_CAP} spread over the sheets "
                     "(any cell id is accepted by fill)")
    # outline: one header per sheet, the char budget shared fairly between sheets
    lines = [[_outline_line(s) for s in g] for g in per_sheet]
    heads = [f"## sheet {book.sheets[i][0]!r}" + (f" ({book.sheets[i][2]})" if book.sheets[i][2] != "visible" else "")
             for i in range(len(per_sheet))]
    budget = _OUTLINE_CAP - sum(len(h) + 30 for h in heads)
    caps = _water_fill([sum(len(x) + 1 for x in g) for g in lines], max(0, budget))
    out = []
    for h, g, cap in zip(heads, lines, caps):
        out.append(h)
        used = 0
        for k, x in enumerate(g):
            if used + len(x) + 1 > cap:
                out.append(f"… ({len(g) - k} more slots in this sheet)")
                break
            out.append(x)
            used += len(x) + 1
    slots = [s for g in per_sheet for s in g]
    fonts = _xlsx_fonts(book)
    return {"format": "xlsx", "fonts": fonts, "slots": slots, "outline": "\n".join(out),
            "warnings": warns + _font_warnings(set(fonts))}


# ---------------------------------------------------------------------------------------------- xlsx byte splicing
def _xesc(s: str) -> str:
    s = re.sub(r"_(x[0-9A-Fa-f]{4}_)", r"_x005F_\1", s)
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


_ENT_RE = re.compile(r"&(amp|lt|gt|quot|apos|#\d+|#x[0-9A-Fa-f]+);")


def _xunesc(s: str) -> str:
    def rep(m):
        g = m.group(1)
        if g[0] == "#":
            return chr(int(g[2:], 16) if g[1] in "xX" else int(g[1:]))
        return {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'"}[g]

    return _ENT_RE.sub(rep, s)


def _t_elem(pfx: str, text: str) -> str:
    sp = ' xml:space="preserve"' if (text != text.strip() or "\n" in text or "\t" in text) else ""
    return f"<{pfx}t{sp}>{_xesc(text)}</{pfx}t>"


_NUM_RE = re.compile(r"^[+-]?(?:0|[1-9]\d{0,14})(?:\.\d+)?$")
_DATE_RE = re.compile(r"^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\.?$")


def _cell_pattern(addr: str) -> re.Pattern:
    return re.compile(r'<(?P<pfx>(?:[A-Za-z_][\w.-]*:)?)c(?P<attrs>\s[^>]*?\br="' + addr
                      + r'"[^>]*?)(?:/>|>(?P<body>.*?)</(?P=pfx)c>)', re.S)


def _set_attr(attrs: str, name: str, value: str | None) -> str:
    attrs = re.sub(r'\s' + name + r'="[^"]*"', "", attrs)
    if value is not None:
        attrs += f' {name}="{value}"'
    return attrs


class _XlsxWriter:
    def __init__(self, book: _Book):
        self.book = book
        self.sheet_bytes: dict[str, str] = {}
        self.sst_new: list[str] = []
        self.sst_index: dict[str, int] | None = None
        self.sst_count_delta = 0
        self.sst_text: str | None = None
        self.merges: dict[str, list] = {}

    def sheet(self, part: str) -> str:
        if part not in self.sheet_bytes:
            self.sheet_bytes[part] = self.book.pkg.raw(part).decode("utf-8")
        return self.sheet_bytes[part]

    def merge_anchor(self, part: str, r: int, c: int):
        if part not in self.merges:
            self.merges[part] = [_parse_range(m) for m in
                                 re.findall(r'<(?:\w+:)?mergeCell\s[^>]*?\bref="([^"]+)"', self.sheet(part))]
        for r1, c1, r2, c2 in self.merges[part]:
            if r1 <= r <= r2 and c1 <= c <= c2:
                return r1, c1
        return r, c

    def sst_ref(self, text: str) -> int:
        if self.sst_index is None:
            self.sst_index = {}
            for i, (t, rich) in enumerate(zip(self.book.sst, self.book.sst_rich)):
                if not rich and t not in self.sst_index:
                    self.sst_index[t] = i
            for k, t in enumerate(self.sst_new):
                self.sst_index.setdefault(t, len(self.book.sst) + k)
        if text in self.sst_index:
            return self.sst_index[text]
        i = len(self.book.sst) + len(self.sst_new)
        self.sst_new.append(text)
        self.sst_index[text] = i
        return i

    def set_cell(self, part: str, r: int, c: int, text: str) -> tuple[list[str], dict]:
        notes: list[str] = []
        addr = f"{_col_letters(c)}{r}"
        data = self.sheet(part)
        m = _cell_pattern(addr).search(data)
        if m:
            pfx, attrs, body = m.group("pfx"), m.group("attrs"), m.group("body") or ""
            if re.search(r"<" + re.escape(pfx) + r"f[\s>/]", body):
                raise ValueError(f"{addr} holds a formula: refusing to overwrite")
            old_t = re.search(r'\st="([^"]*)"', attrs)
            old_t = old_t.group(1) if old_t else "n"
            sm = re.search(r'\ss="(\d+)"', attrs)
            s = sm.group(1) if sm else "0"
            if old_t == "s":
                vm = re.search(r"<" + re.escape(pfx) + r"v>(\d+)<", body)
                i = _int(vm.group(1), -1) if vm else -1
                if 0 <= i < len(self.book.sst_rich) and self.book.sst_rich[i]:
                    notes.append("old value was rich text; new text uses the cell style font")
            elif old_t == "inlineStr" and re.search(r"<" + re.escape(pfx) + r"r>", body):
                notes.append("old value was rich text; new text uses the cell style font")
            if old_t == "s":
                self.sst_count_delta -= 1
        else:
            pfx, attrs, s, old_t = None, None, None, None
        if s is None:
            s = self._default_style(data, r, c)
        st = self.book.style(s)
        if st["locked"] and re.search(r'<(?:\w+:)?sheetProtection\b[^>]*\bsheet="(?:1|true)"', data):
            raise ValueError(f"{addr} is a locked cell on a protected sheet (the form author locked it); "
                             "refusing to write")
        attrs_new = attrs if attrs is not None else f' r="{addr}"' + (f' s="{s}"' if s != "0" else "")
        attrs_new = _set_attr(_set_attr(attrs_new, "vm", None), "cm", None)
        pfx = pfx if pfx is not None else self._prefix(data)
        if text.startswith("="):
            raise ValueError("formulas are not written; text starting with '=' refused")
        value_kind = "string"
        if text == "":
            attrs_new = _set_attr(attrs_new, "t", None)
            body_new = None
            value_kind = "empty"
        elif _NUM_RE.match(text) and not st["text"] and not (len(text) > 1 and text.lstrip("+-").startswith("0")
                                                             and not text.lstrip("+-").startswith("0.")):
            attrs_new = _set_attr(attrs_new, "t", None)
            body_new = f"<{pfx}v>{text.lstrip('+')}</{pfx}v>"
            value_kind = "number"
        elif st["date"] and _DATE_RE.match(text):
            y, mo, d = map(int, _DATE_RE.match(text).groups())
            base = _dt.date(1904, 1, 1) if self.book.date1904 else _dt.date(1899, 12, 30)
            serial = (_dt.date(y, mo, d) - base).days
            attrs_new = _set_attr(attrs_new, "t", None)
            body_new = f"<{pfx}v>{serial}</{pfx}v>"
            value_kind = "date"
        elif self.book.sst_part:
            idx = self.sst_ref(text)
            self.sst_count_delta += 1
            attrs_new = _set_attr(attrs_new, "t", "s")
            body_new = f"<{pfx}v>{idx}</{pfx}v>"
        else:
            attrs_new = _set_attr(attrs_new, "t", "inlineStr")
            body_new = f"<{pfx}is>{_t_elem(pfx, text)}</{pfx}is>"
        if "\n" in text and not st["wrap"]:
            notes.append("cell style has no wrap text: Excel shows the line breaks only after enabling wrap")
        cell = f"<{pfx}c{attrs_new}" + (f">{body_new}</{pfx}c>" if body_new else "/>")
        if m:
            data = data[:m.start()] + cell + data[m.end():]
        else:
            data = self._insert_cell(data, r, c, cell, pfx)
            notes.append(f"cell {addr} did not exist; created")
        self.sheet_bytes[part] = data
        return notes, {"kind": value_kind, "s": s}

    @staticmethod
    def _prefix(data: str) -> str:
        m = re.search(r"<((?:[A-Za-z_][\w.-]*:)?)sheetData[\s/>]", data)
        return m.group(1) if m else ""

    def _default_style(self, data: str, r: int, c: int) -> str:
        rm = re.search(r'<(?:\w+:)?row\s[^>]*?\br="' + str(r) + r'"[^>]*>', data)
        if rm and re.search(r'customFormat="(1|true)"', rm.group(0)):
            sm = re.search(r'\ss="(\d+)"', rm.group(0))
            if sm:
                return sm.group(1)
        if r > 1:  # continuing a list/table: take the format of the cell directly above
            am = _cell_pattern(f"{_col_letters(c)}{r - 1}").search(data)
            if am:
                sm = re.search(r'\ss="(\d+)"', am.group("attrs"))
                return sm.group(1) if sm else "0"
        for cm in re.finditer(r"<(?:\w+:)?col\s[^>]*>", data):
            tag = cm.group(0)
            mn = re.search(r'\bmin="(\d+)"', tag)
            mx = re.search(r'\bmax="(\d+)"', tag)
            if mn and mx and int(mn.group(1)) <= c <= int(mx.group(1)):
                sm = re.search(r'\bstyle="(\d+)"', tag)
                return sm.group(1) if sm else "0"
        return "0"

    def _insert_cell(self, data: str, r: int, c: int, cell: str, pfx: str) -> str:
        row_re = re.compile(r"<(?P<pfx>(?:[A-Za-z_][\w.-]*:)?)row(?P<attrs>\s[^>]*?\br=\"" + str(r)
                            + r"\"[^>]*?)(?:/>|>(?P<body>.*?)</(?P=pfx)row>)", re.S)
        m = row_re.search(data)
        if m:
            rp, attrs, body = m.group("pfx"), m.group("attrs"), m.group("body") or ""
            sp = re.search(r'\sspans="(\d+):(\d+)"', attrs)
            if sp and not (int(sp.group(1)) <= c <= int(sp.group(2))):
                attrs = _set_attr(attrs, "spans", None)
            pos = len(body)
            for cm in re.finditer(r"<" + re.escape(rp) + r"c\s[^>]*?\br=\"([A-Z]+)\d+\"", body):
                if _col_num(cm.group(1)) > c:
                    pos = cm.start()
                    break
            body = body[:pos] + cell + body[pos:]
            return data[:m.start()] + f"<{rp}row{attrs}>{body}</{rp}row>" + data[m.end():]
        new_row = f'<{pfx}row r="{r}">{cell}</{pfx}row>'
        empty = re.search(r"<" + re.escape(pfx) + r"sheetData\s*/>", data)
        if empty:
            return data[:empty.start()] + f"<{pfx}sheetData>{new_row}</{pfx}sheetData>" + data[empty.end():]
        sd = re.search(r"<" + re.escape(pfx) + r"sheetData[^>]*>", data)
        end = data.index(f"</{pfx}sheetData>")
        for rm in re.finditer(r"<" + re.escape(pfx) + r"row\s[^>]*?\br=\"(\d+)\"", data[sd.end():end]):
            if int(rm.group(1)) > r:
                p = sd.end() + rm.start()
                return data[:p] + new_row + data[p:]
        return data[:end] + new_row + data[end:]

    def replace_all(self, find: str, rep: str) -> tuple[int, set[str]]:
        total = 0
        touched: set[str] = set()
        t_re = re.compile(r"(<(?:\w+:)?rPh\b.*?</(?:\w+:)?rPh>)|(<(?P<p>(?:\w+:)?)t(?:\s[^>]*)?>)(.*?)(</(?P=p)t>)",
                          re.S)

        def sub(m, counter):
            if m.group(1):
                return m.group(0)
            raw = m.group(4)
            txt = _xunesc(raw)
            if find not in txt:
                return m.group(0)
            counter[0] += txt.count(find)
            new = txt.replace(find, rep)
            open_tag = m.group(2)
            if new != new.strip() and "xml:space" not in open_tag:
                open_tag = open_tag[:-1] + ' xml:space="preserve">'
            return open_tag + _xesc(new) + m.group(5)

        if self.book.sst_part:
            if self.sst_text is None:
                self.sst_text = self.book.pkg.raw(self.book.sst_part).decode("utf-8")
            cnt = [0]
            self.sst_text = t_re.sub(lambda m: sub(m, cnt), self.sst_text)
            if cnt[0]:
                touched.add(self.book.sst_part)
                total += cnt[0]
                # keep the in-memory string table in sync for later set/sst reuse
                self.book.sst = [t.replace(find, rep) for t in self.book.sst]
            for k, t in enumerate(self.sst_new):  # strings appended by earlier set edits
                if find in t:
                    total += t.count(find)
                    self.sst_new[k] = t.replace(find, rep)
                    touched.add(self.book.sst_part)
            self.sst_index = None
        is_re = re.compile(r"<(?P<p>(?:\w+:)?)is>.*?</(?P=p)is>", re.S)
        for _name, part, _state in self.book.sheets:
            data = self.sheet_bytes.get(part)
            raw = self.book.pkg.raw(part)
            if data is None and b"is>" not in raw:
                continue
            data = self.sheet(part)
            cnt = [0]
            data = is_re.sub(lambda m: t_re.sub(lambda mm: sub(mm, cnt), m.group(0)), data)
            if cnt[0]:
                self.sheet_bytes[part] = data
                touched.add(part)
                total += cnt[0]
        return total, touched

    def sst_bytes(self) -> bytes | None:
        if not self.book.sst_part:
            return None
        if not self.sst_new and self.sst_count_delta == 0 and self.sst_text is None:
            return None
        txt = self.sst_text if self.sst_text is not None else self.book.pkg.raw(self.book.sst_part).decode("utf-8")
        m = re.search(r"<(?P<p>(?:\w+:)?)sst\b[^>]*?(/?)>", txt)
        pfx = m.group("p")
        if self.sst_new:
            items = "".join(f"<{pfx}si>{_t_elem(pfx, t)}</{pfx}si>" for t in self.sst_new)
            if m.group(2) == "/":
                txt = txt[:m.end() - 2] + f">{items}</{pfx}sst>" + txt[m.end():]
            else:
                end = txt.rindex(f"</{pfx}sst>")
                txt = txt[:end] + items + txt[end:]
        m = re.search(r"<(?:\w+:)?sst\b[^>]*>", txt)
        tag = m.group(0)
        new_tag = tag
        um = re.search(r'\buniqueCount="(\d+)"', tag)
        if um:
            new_tag = new_tag.replace(um.group(0), f'uniqueCount="{int(um.group(1)) + len(self.sst_new)}"')
        cm = re.search(r'\bcount="(\d+)"', tag)
        if cm:
            new_tag = new_tag.replace(cm.group(0), f'count="{max(0, int(cm.group(1)) + self.sst_count_delta)}"', 1)
        txt = txt[:m.start()] + new_tag + txt[m.end():]
        return txt.encode("utf-8")


def _workbook_full_calc(raw: bytes) -> bytes:
    txt = raw.decode("utf-8")
    m = re.search(r"<(?P<p>(?:\w+:)?)calcPr\b[^>]*?/?>", txt)
    if m:
        tag = m.group(0)
        if re.search(r'fullCalcOnLoad="(1|true)"', tag):
            return raw
        close = "/>" if tag.endswith("/>") else ">"
        new = _set_attr(tag[: -len(close)], "fullCalcOnLoad", "1") + close
        return (txt[:m.start()] + new + txt[m.end():]).encode("utf-8")
    pm = re.search(r"<((?:\w+:)?)workbook\b", txt)
    pfx = pm.group(1) if pm else ""
    for after in ("definedNames", "externalReferences", "functionGroups", "sheets"):
        end = txt.find(f"</{pfx}{after}>")
        if end >= 0:
            p = end + len(f"</{pfx}{after}>")
            return (txt[:p] + f'<{pfx}calcPr fullCalcOnLoad="1"/>' + txt[p:]).encode("utf-8")
    return raw


def _xlsx_fill(path: str, out: str, edits: list[dict]) -> dict:
    pkg = _Pkg(path)
    book = _Book(pkg)
    by_name = {n: p for n, p, _s in book.sheets}
    w = _XlsxWriter(book)
    applied, failed = [], []
    expect: list[tuple[str, int, int, str, str]] = []
    touched: set[str] = set()
    for e in edits:
        op = e.get("op")
        try:
            if op == "replace":
                find, rep = e.get("find") or "", _clean_text(str(e.get("replace", "")))
                if not find:
                    raise ValueError("replace needs a non-empty 'find'")
                cnt, parts = w.replace_all(find, rep)
                if not cnt:
                    raise ValueError(f"replace: {find!r} not found")
                touched |= parts
                applied.append({"id": None, "op": op, "lines": [rep], "font": None, "box": None,
                                "lineSpacing": None, "count": cnt})
                expect = [(sn, r, c, t.replace(find, rep) if k == "string" else t, k)
                          for sn, r, c, t, k in expect]
                continue
            if op != "set":
                raise ValueError(f"op {op!r} is not supported for xlsx (use set / replace)")
            sid = e.get("id", "")
            if "!" not in sid:
                raise ValueError(f"bad xlsx id {sid!r} (expected 'Sheet!B4')")
            sname, addr = sid.rsplit("!", 1)
            sname = sname.strip("'")
            part = by_name.get(sname)
            if part is None:
                raise ValueError(f"unknown sheet {sname!r}")
            r, c = _split_addr(addr)
            notes = []
            ar, ac = w.merge_anchor(part, r, c)
            if (ar, ac) != (r, c):
                notes.append(f"{addr} is inside a merged range; wrote to its top-left cell "
                             f"{_col_letters(ac)}{ar}")
                r, c = ar, ac
            text = _clean_text(str(e.get("text", "")))
            n2, info = w.set_cell(part, r, c, text)
            notes += n2
            touched.add(part)
            expect.append((sname, r, c, text, info["kind"]))
            entry = {"id": sid, "op": op, "lines": text.split("\n"), "font": book.font(info["s"]), "box": None,
                     "lineSpacing": None, "valueType": info["kind"]}
            if notes:
                entry["notes"] = notes
            applied.append(entry)
        except Exception as ex:  # noqa: BLE001
            failed.append({"edit": e, "error": str(ex)})
    verify = {"reopened": False, "textsFound": False, "untouchedIdentical": False, "notes": []}
    if failed:
        verify["notes"].append("not written: some edits failed")
        return {"ok": False, "applied": applied, "failed": failed, "verify": verify}
    changed: dict[str, bytes] = {}
    for part in touched:
        if part in w.sheet_bytes:
            changed[part] = w.sheet_bytes[part].encode("utf-8")
    sst = w.sst_bytes()
    if sst is not None:
        changed[book.sst_part] = sst
    if changed:
        has_f = any(re.search(rb"<(?:\w+:)?f[\s>/]", pkg.raw(p)) for _n, p, _s in book.sheets)
        if has_f:
            changed[book.wb_part] = _workbook_full_calc(pkg.raw(book.wb_part))
            if changed[book.wb_part] == pkg.raw(book.wb_part):
                del changed[book.wb_part]
            else:
                verify["notes"].append("workbook has formulas: set calcPr fullCalcOnLoad=1 so Excel recalculates "
                                       "dependent cells (Excel may ask to save on close)")
    for p, b in changed.items():
        etree.fromstring(b, _PARSER)  # well-formedness of every spliced part
    return _finish(pkg, out, changed, applied, failed, verify, lambda tmp: _xlsx_verify(tmp, expect))


def _xlsx_verify(tmp: str, expect) -> tuple[bool, bool, list[str]]:
    import openpyxl

    size = sum(i.file_size for i in zipfile.ZipFile(tmp).infolist())
    ro = size > 30_000_000
    wb = openpyxl.load_workbook(tmp, read_only=ro)
    missing = []
    for sname, r, c, text, kind in expect:
        ws = wb[sname]
        if ro:
            vals = list(ws.iter_rows(min_row=r, max_row=r, min_col=c, max_col=c, values_only=True))
            val = vals[0][0] if vals and vals[0] else None
        else:
            val = ws.cell(row=r, column=c).value
        ok = False
        if kind == "empty":
            ok = val in (None, "")
        elif kind == "number":
            ok = isinstance(val, (int, float)) and abs(float(val) - float(text)) < 1e-9
        elif kind == "date":
            y, mo, d = map(int, _DATE_RE.match(text).groups())
            ok = hasattr(val, "year") and (val.year, val.month, val.day) == (y, mo, d)
        else:
            ok = val == text
        if not ok:
            missing.append(f"{sname}!{_col_letters(c)}{r}={val!r}")
    if ro:
        wb.close()
    notes = [f"openpyxl reopened {len(wb.sheetnames)} sheets" + (" (read-only mode)" if ro else "")]
    if missing:
        notes.append(f"cell values not as written: {missing[:5]}")
    return True, not missing, notes


# ============================================================================================================ API
def _kind(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    if ext in (".pptx", ".pptm", ".potx"):
        return "pptx"
    if ext in (".xlsx", ".xlsm", ".xltx"):
        return "xlsx"
    raise ValueError(f"unsupported extension {ext!r} (pptx/xlsx only)")


def inspect(path: str) -> dict:
    return _pptx_inspect(path) if _kind(path) == "pptx" else _xlsx_inspect(path)


def fill(path: str, out: str, edits: list[dict]) -> dict:
    try:
        k = _kind(path)
        return _pptx_fill(path, out, edits) if k == "pptx" else _xlsx_fill(path, out, edits)
    except ValueError as ex:
        return {"ok": False, "applied": [], "failed": [{"edit": None, "error": str(ex)}],
                "verify": {"reopened": False, "textsFound": False, "untouchedIdentical": False, "notes": []}}
