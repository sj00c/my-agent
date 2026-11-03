"""Font availability on Mac/Windows and text-width measurement for filled forms.

Filling a form in place keeps the form's own fonts, so the result shows on another PC exactly when the form itself
does. This module says, per font face, where it exists (Windows system, Hancom Office, Microsoft Office, Mac) and
measures text so a fill that will not fit its cell is caught before anyone opens the file. Widths come from the real
font file when one is installed here, else from font-metrics.json (glyph advances only, generated on a Mac with Hancom
and Office by font_metrics_gen.py), else from a rough estimate.
"""
from __future__ import annotations

import glob
import json
import math
import ntpath
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
HANCOM_FONTS = "/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared"
OFFICE_FONTS = "/Applications/Microsoft Word.app/Contents/Resources/DFonts"
TABLE = os.path.join(HERE, "font-metrics.json")
CACHE = os.path.join(tempfile.gettempdir(), "mybot-fontmap-v2.json")
FONT_FILES = (".ttf", ".otf", ".ttc", ".otc")

# Fonts every Korean Windows 10/11 PC has (system fonts incl. the Korean supplemental set), by English and Korean name.
WINDOWS_SYSTEM = {
    "맑은 고딕", "Malgun Gothic", "맑은 고딕 Semilight", "Malgun Gothic Semilight", "굴림", "Gulim", "굴림체", "GulimChe",
    "돋움", "Dotum", "돋움체", "DotumChe", "바탕", "Batang", "바탕체", "BatangChe", "궁서", "Gungsuh", "궁서체", "GungsuhChe",
    "Arial", "Arial Black", "Arial Narrow", "Times New Roman", "Calibri", "Calibri Light", "Cambria", "Cambria Math", "Candara",
    "Consolas", "Constantia", "Corbel", "Courier New", "Georgia", "Segoe UI", "Segoe UI Light", "Segoe UI Semibold",
    "Segoe UI Semilight", "Segoe UI Black", "Segoe UI Symbol", "Segoe UI Emoji", "Tahoma", "Trebuchet MS", "Verdana", "Symbol",
    "Wingdings", "Webdings", "Impact", "Lucida Console", "Lucida Sans Unicode", "Microsoft Sans Serif", "Bahnschrift", "Gadugi",
    "Ebrima", "Franklin Gothic Medium", "Gabriola", "MS Gothic", "MS Mincho", "Yu Gothic", "SimSun", "Microsoft YaHei",
    "Microsoft JhengHei", "Sylfaen", "Comic Sans MS", "Palatino Linotype", "Sitka Text", "Ink Free", "Javanese Text",
}
# Microsoft Office for Windows installs these on top of the system fonts.
WINDOWS_OFFICE = {
    "Aptos", "Aptos Display", "Aptos Narrow", "Century Gothic", "Garamond", "Book Antiqua", "Bookman Old Style",
    "Century", "Franklin Gothic Book", "Gill Sans MT", "Haettenschweiler", "Lucida Sans", "Tw Cen MT", "Wingdings 2", "Wingdings 3",
}
# Generic names that every renderer maps on its own (theme or symbolic fonts).
GENERIC = {"+mj-lt", "+mn-lt", "+mj-ea", "+mn-ea", "+mj-cs", "+mn-cs", "Symbol", "Wingdings"}


def _style_rank(font):
    """0 for the upright regular face; larger for italic, bold and other weights, so a family name maps to its regular."""
    try:
        os2 = font["OS/2"]
        italic, bold, weight = os2.fsSelection & 1, (os2.fsSelection >> 5) & 1, os2.usWeightClass
    except Exception:
        return 0
    return italic * 10000 + bold * 1000 + abs(weight - 400)


def _families(paths):
    """family / full name -> [file, index in collection], preferring each family's regular face."""
    from fontTools.ttLib import TTCollection, TTFont
    out, ranks = {}, {}
    for path in paths:
        try:
            fonts = TTCollection(path, lazy=True).fonts if path.lower().endswith((".ttc", ".otc")) else [TTFont(path, lazy=True)]
        except Exception:
            continue
        for index, font in enumerate(fonts):
            try:
                records = font["name"].names
            except Exception:
                continue
            rank = _style_rank(font)
            for record in records:
                if record.nameID in (1, 4, 16):
                    try:
                        name = record.toUnicode().strip()
                    except Exception:
                        continue
                    if name and rank < ranks.get(name, math.inf):
                        out[name], ranks[name] = [path, index], rank
    return out


def font_dirs(platform=sys.platform, env=os.environ):
    """[(source, [folder glob patterns])] searched for font files, in priority order. Windows: the system and per-user
    font folders, then Hancom Office's own TTF folders (Program Files[ (x86)]\\Hnc\\...\\Shared\\TTF for 한글 2014-2024,
    e.g. Office 2020\\HOffice110, Office 2022\\HOffice120, Office 2024\\HOffice130). Hancom Office for Windows reads
    the Windows font of a name first, as here."""
    if platform == "darwin":
        return [("hancom", [HANCOM_FONTS]), ("office", [OFFICE_FONTS]),
                ("mac", ["/System/Library/Fonts", "/Library/Fonts", os.path.expanduser("~/Library/Fonts"), "/System/Library/AssetsV2"])]
    if platform == "win32":
        windir = env.get("WINDIR") or env.get("SystemRoot") or "C:\\Windows"
        local = env.get("LOCALAPPDATA") or ntpath.join(env.get("USERPROFILE") or "C:\\Users\\Default", "AppData", "Local")
        program_files = []
        for root in (env.get("ProgramFiles"), env.get("ProgramFiles(x86)"), env.get("ProgramW6432"), "C:\\Program Files", "C:\\Program Files (x86)"):
            if root and root.lower() not in (p.lower() for p in program_files):
                program_files.append(root)
        return [("windows", [ntpath.join(windir, "Fonts"), ntpath.join(local, "Microsoft", "Windows", "Fonts")]),
                ("hancom", [ntpath.join(root, "Hnc", "**", "Shared", "TTF") for root in program_files])]
    return []


def _font_files(pattern):
    roots = glob.glob(pattern, recursive=True) if "*" in pattern else [pattern]
    return [p for root in roots for p in glob.glob(os.path.join(root, "**", "*"), recursive=True) if p.lower().endswith(FONT_FILES)]


def font_index():
    """name -> {"source": "hancom"|"office"|"mac"|"windows", "path": file, "index": n}, cached for a day. Empty without
    fontTools (then widths come from font-metrics.json)."""
    try:
        if time.time() - os.path.getmtime(CACHE) < 86400:
            with open(CACHE, encoding="utf-8") as handle:
                return json.load(handle)
    except (OSError, ValueError):
        pass
    try:
        import fontTools  # noqa: F401
    except ImportError:
        return {}
    index = {}
    for source, patterns in font_dirs():
        for name, (path, number) in _families([p for pattern in patterns for p in _font_files(pattern)]).items():
            index.setdefault(name, {"source": source, "path": path, "index": number})
    try:
        with open(CACHE, "w", encoding="utf-8") as handle:
            json.dump(index, handle, ensure_ascii=False)
    except OSError:
        pass
    return index


_TABLE = None


def metrics_table():
    """font-metrics.json: {"fonts": {name: metrics}, "aliases": {other name of the same font: name}, "substitutes":
    {name without a font file (Hancom HFT fonts) -> the font Hancom's own substitution table falls back to},
    "families": {"hancom" | "office" | "mac": [names shipped there]}}."""
    global _TABLE
    if _TABLE is None:
        try:
            with open(TABLE, encoding="utf-8") as handle:
                _TABLE = json.load(handle)
        except (OSError, ValueError):
            _TABLE = {}
        _TABLE["families"] = {source: set(names) for source, names in (_TABLE.get("families") or {}).items()}
    return _TABLE


def known_sources(name):
    """Where a font name is known to ship ("hancom", "office", "mac"), per the table generated on a Mac with Hancom and Office."""
    table = metrics_table()
    target = (table.get("aliases") or {}).get(name)
    return {source for source, names in table["families"].items() if name in names or (target and target in names)}


def compat(names, platform=sys.platform):
    """Where each font face shows correctly. windows: system | office | hancom | missing; mac: hancom | office | mac |
    missing (on a Mac: this Mac's own fonts; elsewhere: the font lists recorded in font-metrics.json)."""
    index = font_index()
    report = []
    for name in sorted({n for n in names if n}):
        if name in GENERIC or name.startswith("+"):
            report.append({"name": name, "windows": "theme", "mac": "theme"})
            continue
        found = index.get(name)
        known = known_sources(name)
        sources = known | {found["source"]} if found else known
        if name in WINDOWS_SYSTEM:
            windows = "system"
        elif name in WINDOWS_OFFICE:
            windows = "office"
        elif "hancom" in sources:
            # Hancom Office ships the same font set on Windows and Mac (assumption: same product font bundle).
            windows = "hancom"
        elif "office" in sources:
            windows = "office"
        else:
            windows = "missing"
        if found and platform == "darwin":
            mac = found["source"]
        else:
            mac = next((source for source in ("hancom", "office", "mac") if source in known), "missing")
        entry = {"name": name, "windows": windows, "mac": mac}
        if windows == "missing":
            entry["warning"] = "Windows PC에 없는 글꼴: 대체 글꼴로 바뀌어 줄바꿈·쪽 배치가 달라질 수 있음"
        elif not found and platform == "darwin":
            entry["warning"] = "이 Mac에 없는 글꼴: 여기서는 대체 글꼴로 보이며 칸 맞춤을 정확히 잴 수 없음"
        elif not found:
            entry["warning"] = "이 PC에 없는 글꼴: 여기서는 대체 글꼴로 보임" + (
                " (칸 맞춤은 저장된 글꼴 폭 표로 잼)" if _table_metrics(name) else ", 칸 맞춤을 정확히 잴 수 없음")
        report.append(entry)
    return report


def _file_metrics(name):
    """{code point: advance in em} from the installed font file of this name, or None."""
    found = font_index().get(name)
    if not found:
        return None
    try:
        from fontTools.ttLib import TTCollection, TTFont
        path, number = found["path"], found["index"]
        font = TTCollection(path).fonts[number] if path.lower().endswith((".ttc", ".otc")) else TTFont(path)
        cmap = font.getBestCmap() or {}
        hmtx = font["hmtx"].metrics
        upem = font["head"].unitsPerEm
        return {ord_: hmtx[glyph][0] / upem for ord_, glyph in cmap.items() if glyph in hmtx}
    except Exception:
        return None


def _table_metrics(name):
    """(font name in the table, {code point: advance in em}, whether it is a substitute) from font-metrics.json, or None.
    Entry format: upem; runs = [[first code point, advance | [advance, repeat], ...], ...] in font units; blocks =
    [[first, last, default advance, {code point: advance} exceptions(, coverage set id)], ...] for Hangul syllables /
    CJK ideographs, where coverage[id] = [first, count, ...] lists the code points a partial font has."""
    table = metrics_table()
    fonts = table.get("fonts") or {}
    key = name if name in fonts else (table.get("aliases") or {}).get(name)
    substitute = not key and name in (table.get("substitutes") or {})
    if substitute:
        key = table["substitutes"][name]
    entry = fonts.get(key) if key else None
    if not entry:
        return None
    upem = float(entry["upem"])
    metrics = {}
    for first, last, default, exceptions, *covered in entry.get("blocks") or []:
        if covered:
            flat = table["coverage"][str(covered[0])]
            codes = [code for start, count in zip(flat[::2], flat[1::2]) for code in range(start, start + count)]
        else:
            codes = range(first, last + 1)
        metrics.update(dict.fromkeys(codes, default / upem))
        metrics.update({int(code): advance / upem for code, advance in exceptions.items()})
    for run in entry.get("runs") or []:
        code = run[0]
        for item in run[1:]:
            advance, repeat = item if isinstance(item, list) else (item, 1)
            metrics.update(dict.fromkeys(range(code, code + repeat), advance / upem))
            code += repeat
    return key, metrics, substitute


_FONTS = {}


def _measure(name):
    """(advances or None, what they come from): the installed font file, else the stored table, else the estimate."""
    if name not in _FONTS:
        metrics = _file_metrics(name) if name else None
        if metrics:
            _FONTS[name] = (metrics, name)
        else:
            stored = _table_metrics(name) if name else None
            if stored:
                key, metrics, substitute = stored
                _FONTS[name] = (metrics, f"{key} (저장된 글꼴 폭 표, {name} 대체)" if substitute else f"{key} (저장된 글꼴 폭 표)")
            else:
                _FONTS[name] = (None, "estimate")
    return _FONTS[name]


def text_width_mm(text, font_name, size_pt, ratio=100, spacing=0):
    """Width of one line of text in mm. ratio = 장평 %, spacing = 자간 % (Hancom semantics)."""
    table = _measure(font_name)[0] if font_name else None
    em = 0.0
    for char in text:
        code = ord(char)
        if table and code in table:
            advance = table[code]
        elif char == " ":
            advance = 0.5
        elif code >= 0x1100:
            advance = 1.0
        else:
            advance = 0.55
        em += advance * (ratio / 100.0) + spacing / 100.0
    return em * size_pt * 25.4 / 72.0


def fit(lines, font, box, line_spacing):
    """How many lines `lines` need in `box` vs how many the box holds. None when geometry or font is unknown."""
    if not box or not font or not box.get("widthMm"):
        return None
    margins = box.get("marginsMm") or [0, 0, 0, 0]
    width = max(box["widthMm"] - margins[0] - margins[1], 1.0)
    size = float(font.get("sizePt") or 10)
    needed = 0
    for line in lines:
        w = text_width_mm(line, font.get("name"), size, font.get("ratio") or 100, font.get("spacing") or 0)
        needed += max(1, math.ceil(w / width - 1e-6))
    line_height = size * 25.4 / 72.0 * ((line_spacing or 160) / 100.0)
    height = (box.get("heightMm") or 0) - margins[2] - margins[3]
    available = max(1, int((height + 0.2 * line_height) // line_height)) if height > 0 else None
    result = {"linesNeeded": needed, "linesAvailable": available, "innerWidthMm": round(width, 1),
              "measuredWith": _measure(font.get("name"))[1]}
    if available is not None and needed > available:
        result["overflow"] = (f"칸에 {available}줄이 들어가는데 {needed}줄이 필요함: 칸(행)이 늘어나 아래 내용과 쪽 배치가 밀림. "
                              "글을 줄이거나 칸 높이를 바꿔도 되는지 확인")
    return result
