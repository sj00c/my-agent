"""Regenerates font-metrics.json: glyph advance widths (metrics only, never outlines) of the fonts Korean forms use, so
fonts.text_width_mm can measure text on a PC that lacks the font file (Windows without Hancom, a Mac without Office).

Run on a Mac with Hancom Office HWP and Microsoft Word installed (their bundled fonts are read in place, never copied):

    python3 server/office-form/font_metrics_gen.py            # needs fontTools

Stored per font: units per em; advances of ASCII, Latin-1, punctuation, symbols, enclosed numbers, units, compatibility
jamo and full-width forms as runs; Hangul syllables and CJK ideographs as one default advance plus exceptions. Also
stored: other names of each font (aliases), Hancom's own substitution table for names that have no TTF file (HFT fonts
such as 한양신명조, resolved to a font in this table), and the font names Hancom / Office for Mac / macOS ship, which
fonts.compat uses on other PCs.
"""
from __future__ import annotations

import collections
import itertools
import json
import logging
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fonts  # noqa: E402

# Fonts Korean forms use; the first name is the key when it resolves to a font here.
REQUESTED = [
    "휴먼명조", "휴먼고딕", "한양신명조", "한양중고딕", "HY헤드라인M", "HY견고딕", "HY신명조", "HY중고딕", "HY견명조", "HY그래픽",
    "함초롬바탕", "함초롬돋움", "한컴바탕", "한컴돋움", "한컴 고딕", "한컴산뜻돋움", "맑은 고딕", "맑은 고딕 Semilight", "굴림", "굴림체",
    "돋움", "돋움체", "바탕", "바탕체", "궁서", "궁서체", "새굴림", "Times New Roman", "Arial", "Arial Narrow", "Calibri",
    "Calibri Light", "Cambria", "Candara", "Consolas", "Constantia", "Corbel", "Courier New", "Georgia", "Tahoma", "Verdana",
    "Segoe UI", "Aptos", "Aptos Display", "Aptos Narrow", "Century Gothic", "Garamond", "Book Antiqua", "Bookman Old Style",
    "Century", "Franklin Gothic Book", "Franklin Gothic Medium", "Gill Sans MT", "Palatino Linotype", "Trebuchet MS",
    "Lucida Sans Unicode", "Symbol", "Wingdings", "나눔고딕", "나눔명조", "Apple SD Gothic Neo", "AppleMyungjo", "AppleGothic",
]
# Code point ranges stored glyph by glyph.
RUN_RANGES = [
    (0x0020, 0x007E), (0x00A0, 0x00FF), (0x2000, 0x20CF), (0x2100, 0x218F), (0x2190, 0x21FF), (0x2200, 0x22FF),
    (0x2300, 0x23FF), (0x2460, 0x24FF), (0x2500, 0x257F), (0x25A0, 0x25FF), (0x2600, 0x26FF), (0x2700, 0x27BF),
    (0x3000, 0x303F), (0x3131, 0x318E), (0x3200, 0x32FF), (0x3300, 0x33FF), (0xFF00, 0xFFEF),
]
# Code point blocks stored as default advance + exceptions (+ which code points the font has, when not all of them:
# many Hancom fonts cover only the 2350 KS X 1001 syllables). Sparse or proportional blocks go to the runs instead.
BLOCKS = [(0xAC00, 0xD7A3), (0x4E00, 0x9FFF)]
MIN_BLOCK_GLYPHS = 64
HANCOM_SHARED = fonts.HANCOM_FONTS
OUT = os.path.join(HERE, "font-metrics.json")


def _load(path, number):
    from fontTools.ttLib import TTCollection, TTFont
    return TTCollection(path).fonts[number] if path.lower().endswith((".ttc", ".otc")) else TTFont(path)


def _names(font, ids):
    out = []
    for record in font["name"].names:
        if record.nameID in ids:
            try:
                name = record.toUnicode().strip()
            except Exception:
                continue
            if name and (record.langID, name) not in out:
                out.append((record.langID, name))
    return out


def _runs(cmap, hmtx, ranges):
    """[[first, item, ...]] for present code points; item = advance, or [advance, repeat] for 3+ equal advances."""
    runs = []
    for first, last in ranges:
        current = None
        for code in range(first, last + 1):
            glyph = cmap.get(code)
            if glyph is None or glyph not in hmtx:
                current = None
                continue
            if current is None:
                current = [code]
                runs.append(current)
            current.append(hmtx[glyph][0])
    for run in runs:
        packed = [run[0]]
        for advance, group in itertools.groupby(run[1:]):
            count = len(list(group))
            packed.extend([[advance, count]] if count >= 3 else [advance] * count)
        run[:] = packed
    return runs


def _ranges(codes):
    """Sorted code points as a flat [first, count, first, count, ...] list."""
    flat = []
    for code in codes:
        if flat and flat[-2] + flat[-1] == code:
            flat[-1] += 1
        else:
            flat.extend([code, 1])
    return tuple(flat)


def _blocks(cmap, hmtx, coverage):
    """(blocks, ranges to store glyph by glyph instead). A block the font covers only in part names its shared coverage
    set (registered in `coverage`); a sparse block or one whose advances vary a lot (proportional Hangul) is smaller as
    run-length encoded runs than as default + exceptions."""
    blocks, as_runs = [], []
    for first, last in BLOCKS:
        present = {code: hmtx[cmap[code]][0] for code in range(first, last + 1) if code in cmap and cmap[code] in hmtx}
        if not present:
            continue
        default = collections.Counter(present.values()).most_common(1)[0][0]
        exceptions = {str(code): advance for code, advance in present.items() if advance != default}
        if len(present) < MIN_BLOCK_GLYPHS or len(exceptions) * 10 > len(present):
            as_runs.append((first, last))
            continue
        block = [first, last, default, exceptions]
        if len(present) < last - first + 1:
            block.append(coverage.setdefault(_ranges(sorted(present)), len(coverage)))
        blocks.append(block)
    return blocks, as_runs


def _metrics(path, number, coverage):
    font = _load(path, number)
    cmap, hmtx = font.getBestCmap() or {}, font["hmtx"].metrics
    blocks, as_runs = _blocks(cmap, hmtx, coverage)
    return {"upem": font["head"].unitsPerEm, "runs": _runs(cmap, hmtx, RUN_RANGES + as_runs), "blocks": blocks}


def _hancom_family_faces(paths):
    """The regular face of every family in Hancom's TTF folders."""
    from fontTools.ttLib import TTCollection, TTFont
    best = {}
    for path in paths:
        try:
            faces = TTCollection(path, lazy=True).fonts if path.lower().endswith((".ttc", ".otc")) else [TTFont(path, lazy=True)]
        except Exception:
            continue
        for number, font in enumerate(faces):
            try:
                families = {name for _, name in _names(font, (1, 16))}
            except Exception:
                continue
            rank = fonts._style_rank(font)
            for family in families:
                if family not in best or rank < best[family][0]:
                    best[family] = (rank, (path, number))
    return {face for _, face in best.values()}


def _read_utf16(path):
    try:
        with open(path, encoding="utf-16") as handle:
            return handle.read().splitlines()
    except OSError:
        return []


def _hft_names():
    """Names of Hancom's own HFT fonts (Korean and English), from hftinfo.dat."""
    names = set()
    for line in _read_utf16(os.path.join(HANCOM_SHARED, "Fonts", "hftinfo.dat")):
        if line.startswith("[Family Category"):
            break
        match = re.match(r"^([^;\[=][^=]*)=([^,]*\.HFT)(.*)$", line.strip(), re.I)
        if match:
            names.add(match.group(1).strip())
            english = match.group(3).split(",")[-1].strip()
            if english:
                names.add(english)
    return names


def _substitutes(resolve):
    """Hancom's FontMap.dat: name -> fonts (and font class) it falls back to; kept for names that resolve to a table font."""
    classes, maps, map_class = {}, collections.defaultdict(list), {}
    section = None
    for line in _read_utf16(os.path.join(HANCOM_SHARED, "Fonts", "FontMap.dat")):
        line = line.strip()
        if not line or line.startswith(";"):
            continue
        if line.startswith("["):
            section = line
            continue
        key, _, value = line.partition("=")
        parts = [p.strip() for p in value.split(",") if p.strip()]
        if section == "[Font Class]" and parts:
            classes[key.strip()] = parts
        elif key == "mapFont" and len(parts) > 1:
            maps[parts[0]].extend(parts[1:])
        elif key == "mapFontClass" and len(parts) > 1:
            map_class.setdefault(parts[0], parts[1])
    out = {}
    for name in sorted(set(maps) | set(map_class)):
        if resolve(name):
            continue
        for candidate in maps.get(name, []) + classes.get(map_class.get(name), []):
            target = resolve(candidate) or resolve(next((c for c in maps.get(candidate, []) if resolve(c)), ""))
            if target:
                out[name] = target
                break
    return out


def main():
    logging.getLogger("fontTools").setLevel(logging.ERROR)
    sources = {source: [p for pattern in patterns for p in fonts._font_files(pattern)] for source, patterns in fonts.font_dirs("darwin")}
    by_source = {source: fonts._families(paths) for source, paths in sources.items()}
    index = {}
    for source in ("hancom", "office", "mac"):
        for name, face in by_source[source].items():
            index.setdefault(name, tuple(face))

    faces = {}  # (path, number) -> key
    for name in REQUESTED:
        if name in index:
            faces.setdefault(index[name], name)
    for face in sorted(_hancom_family_faces(sources["hancom"])):
        if face in faces:
            continue
        named = _names(_load(*face), (16, 1))
        korean = [name for lang, name in named if lang == 0x0412]
        faces[face] = (korean or [name for _, name in named])[0]

    table_fonts, aliases, coverage = {}, {}, {}
    for face, key in sorted(faces.items(), key=lambda item: item[1]):
        try:
            metrics = _metrics(*face, coverage)
        except Exception as error:
            print(f"skip {key}: {error}", file=sys.stderr)
            continue
        if metrics["runs"] or metrics["blocks"]:  # symbol fonts without a Unicode cmap have nothing to measure
            table_fonts[key] = metrics
    for name, face in sorted(index.items()):
        key = faces.get(face)
        if key in table_fonts and name != key:
            aliases[name] = key

    resolve = lambda name: name if name in table_fonts else aliases.get(name)
    substitutes = _substitutes(resolve)
    system = fonts._families([p for p in sources["mac"] if p.startswith("/System/Library/Fonts/")])
    families = {
        "hancom": sorted(set(by_source["hancom"]) | _hft_names()),
        "office": sorted(by_source["office"]),
        "mac": sorted(name for name in system if not name.startswith(".")),
    }
    table = {
        "about": "Glyph advance widths (font units) of fonts used in Korean forms, read from the fonts installed on a Mac "
                 "with Hancom Office HWP and Microsoft Office; no glyph outlines. Regenerate: python3 "
                 "server/office-form/font_metrics_gen.py. Format: see fonts._table_metrics.",
        "fonts": table_fonts, "coverage": {str(number): codes for codes, number in coverage.items()},
        "aliases": aliases, "substitutes": substitutes, "families": families,
    }
    with open(OUT, "w", encoding="utf-8") as handle:
        json.dump(table, handle, ensure_ascii=False, separators=(",", ":"))
        handle.write("\n")
    missing = [name for name in REQUESTED if not resolve(name) and name not in substitutes]
    print(f"{len(table_fonts)} fonts, {len(coverage)} coverage sets, {len(aliases)} aliases, {len(substitutes)} substitutes, "
          f"{os.path.getsize(OUT) / 1024:.0f} KB -> {OUT}; not found here: {', '.join(missing) or '-'}")


if __name__ == "__main__":
    main()
