"""Content equality of a Hancom-saved document with our draft, and format sniffing (plan D3 S4/S7).

contentcheck(draft, other, expect): both files are read by the SAME reader (the inspect of their format, so a .hwp
target is compared through a check copy saved in the draft's format). Equal means (a) the normalized text sequence of
paragraphs and cells in reading order is equal (slot ids ignored), (b) the table topology is equal, and (c) the
expected strings appear in order; deleted strings that are still present are reported as a diagnostic only. If our
reader cannot read the other file the result is {parse_error}: a parser failure is not a veto, the caller falls back to
pdftext on Hancom's own PDF of that file.

pdftext(text, draft, expect): the fallback. The whole normalized draft sequence (every paragraph and cell, edited or
untouched) must appear in the PDF text as an ordered subsequence, the expected strings in order, and the deleted strings
nowhere. PDF text cannot tell a line wrap from a space, so this match ignores whitespace altogether.

Normalization is a closed list. N1: whitespace runs (tabs, line breaks, no-break and ideographic spaces) become one
space, ends trimmed. N2: control and format characters (field codes, zero-width marks, Hancom's inline control
placeholders) are removed. Further rules are added only from the Hancom calibration corpus, each with its example.
"""
from __future__ import annotations

import collections
import difflib
import os
import re
import struct
import unicodedata
import zipfile

HWP_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
HWP_SIGNATURE = b"HWP Document File"
HWPX_MIMETYPE = b"application/hwp+zip"
_WS = re.compile(r"\s+")
# The declarations Hancom writes into every document's DefaultJScript; a document with only these runs nothing.
_DEFAULT_SCRIPT = ("var Documents = XHwpDocuments;", "var Document = Documents.Active_XHwpDocument;")
_CELL = re.compile(r"^(?P<table>.+)\.r(?P<row>\d+)\.c(?P<col>\d+)$")


class CrossFormat(Exception):
    """The two files would be read by different readers: equality would compare readers, not documents."""


def normalize(text: str) -> str:
    """N1 + N2."""
    text = "".join(" " if ch.isspace() else ch for ch in text)  # N1: every whitespace character is a space
    text = "".join(ch for ch in text if unicodedata.category(ch) not in ("Cc", "Cf"))  # N2
    return _WS.sub(" ", text).strip()  # N1: one space per run


def units(slots: list[dict]) -> list[dict]:
    """Reading-order text units: paragraphs, cells and captions, a cell or caption only when it has no paragraph slots
    of its own (otherwise its paragraphs stand for it), plus check boxes with their state. Fields are inside paragraphs.
    A cell holding a nested table keeps its own text next to the nested cells' units. pdftext still passes when the
    cell's own text precedes the nested table on the page; otherwise it cannot place both and fails (verify_failed), so
    this never passes a missing text."""
    out = []
    for i, slot in enumerate(slots):
        kind = slot.get("kind")
        if kind in ("cell", "caption"):
            following = slots[i + 1]["id"] if i + 1 < len(slots) else ""
            if following.startswith(slot["id"] + ".p"):
                continue
        elif kind == "check":
            out.append({"id": slot["id"], "kind": "check", "text": f"[{'x' if slot.get('checked') else ' '}] {normalize(slot.get('text') or '')}"})
            continue
        elif kind != "paragraph":
            continue
        out.append({"id": slot["id"], "kind": kind, "text": normalize(slot.get("text") or "")})
    return out


def topology(slots: list[dict]) -> dict[str, list[int]]:
    """Tables (nested included) by their id path, each as the number of cells per row."""
    rows: dict[str, collections.Counter] = {}
    for slot in slots:
        if slot.get("kind") != "cell":
            continue
        match = _CELL.match(slot["id"])
        if match:
            rows.setdefault(match["table"], collections.Counter())[int(match["row"])] += 1
    return {table: [count[r] for r in sorted(count)] for table, count in sorted(rows.items())}


def _expected(expect: dict) -> tuple[list[str], list[str]]:
    """Expected strings as in-order needles (a string spanning paragraphs is one needle per line, since units are
    joined by line breaks and a line break inside a unit is a space after N1), and deleted strings whole: one line of a
    deleted block may rightly remain elsewhere in the form."""
    expected = [normalize(line) for s in expect.get("expected") or [] for line in re.split(r"[\r\n]+", s) if normalize(line)]
    return expected, [normalize(s) for s in expect.get("deleted") or [] if normalize(s)]


def _in_order(haystack: str, needles: list[str]) -> tuple[list[str], list[str]]:
    """(missing, out of order): needles not found at all, and needles found only before an earlier needle."""
    missing, disorder, cursor = [], [], 0
    for needle in needles:
        at = haystack.find(needle, cursor)
        if at >= 0:
            cursor = at + len(needle)
        elif needle in haystack:
            disorder.append(needle)
        else:
            missing.append(needle)
    return missing, disorder


def sequence_diffs(draft: list[str], other: list[str], limit: int = 20) -> list[dict]:
    diffs = []
    for tag, a1, a2, b1, b2 in difflib.SequenceMatcher(None, draft, other, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        name = {"delete": "missing", "insert": "extra", "replace": "changed"}[tag]
        diffs.append({"kind": name, "draftIndex": a1, "otherIndex": b1, "draft": draft[a1:a2][:5], "other": other[b1:b2][:5]})
        if len(diffs) >= limit:
            break
    return diffs


def contentcheck(draft_path: str, other_path: str, expect: dict, inspect) -> dict:
    """`inspect(path) -> {slots}` is the reader of the draft's format; both files must sniff to that format."""
    draft_format, other_format = sniff(draft_path), sniff(other_path)
    if draft_format is None or draft_format != other_format:
        raise CrossFormat(f"contentcheck reads both files with one reader: {draft_format or 'unknown'} vs {other_format or 'unknown'}")
    draft_slots = inspect(draft_path)["slots"]
    try:
        other_slots = inspect(other_path)["slots"]
    except Exception as error:  # noqa: BLE001 — any reader failure on Hancom's file is a parse error, not a verdict
        return {"ok": False, "parse_error": f"{type(error).__name__}: {error}"[:2000], "reader": draft_format}
    a = [unit["text"] for unit in units(draft_slots)]
    b = [unit["text"] for unit in units(other_slots)]
    diffs = sequence_diffs(a, b)
    reordered = bool(diffs) and collections.Counter(a) == collections.Counter(b)
    draft_tables, other_tables = topology(draft_slots), topology(other_slots)
    topology_diffs = [{"table": table, "draft": draft_tables.get(table), "other": other_tables.get(table)}
                      for table in sorted(set(draft_tables) | set(other_tables)) if draft_tables.get(table) != other_tables.get(table)]
    expected, deleted = _expected(expect)
    joined = "\n".join(b)
    missing, disorder = _in_order(joined, expected)
    ok = not diffs and not topology_diffs and not missing and not disorder
    return {
        "ok": ok, "reader": draft_format, "units": len(a), "tables": len(draft_tables),
        "sequence": diffs, "reordered": reordered, "topology": topology_diffs,
        "expectedMissing": missing, "expectedOutOfOrder": disorder,
        # Diagnostic only: a deleted string may legitimately remain elsewhere in the form.
        "deletedPresent": [s for s in deleted if s in joined],
    }


def _squeeze(text: str) -> str:
    return "".join(normalize(text).split())


def pdftext(pdf_text: str, draft_path: str, expect: dict, inspect) -> dict:
    sequence = [unit for unit in units(inspect(draft_path)["slots"]) if unit["kind"] != "check" and unit["text"]]
    stream = _squeeze(pdf_text)
    cursor, first_unmatched = 0, None
    for index, unit in enumerate(sequence):
        at = stream.find(_squeeze(unit["text"]), cursor)
        if at < 0:
            first_unmatched = {"index": index, "id": unit["id"], "text": unit["text"][:300],
                               "foundEarlier": _squeeze(unit["text"]) in stream}
            break
        cursor = at + len(_squeeze(unit["text"]))
    expected, deleted = _expected(expect)
    missing, disorder = _in_order(stream, [_squeeze(s) for s in expected])
    present = [s for s in deleted if _squeeze(s) in stream]
    ok = first_unmatched is None and not missing and not disorder and not present
    return {"ok": ok, "contentCheck": "hancom_pdf", "units": len(sequence), "firstUnmatched": first_unmatched,
            "expectedMissing": missing, "expectedOutOfOrder": disorder, "deletedPresent": present}


def sniff(path: str) -> str | None:
    """'hwp' (CFB with the HWP FileHeader), 'hwpx' (zip whose first entry is the HWPX mimetype) or None."""
    with open(path, "rb") as handle:
        head = handle.read(8)
    if head == HWP_MAGIC:
        import olefile
        try:
            with olefile.OleFileIO(path) as ole:
                return "hwp" if ole.exists("FileHeader") and ole.openstream("FileHeader").read(32).startswith(HWP_SIGNATURE) else None
        except OSError:
            return None
    if head[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(path) as archive:
                names = archive.namelist()
                return "hwpx" if names and names[0] == "mimetype" and archive.read("mimetype").strip() == HWPX_MIMETYPE else None
        except (zipfile.BadZipFile, KeyError):
            return None
    return None


def _hwp_has_scripts(ole, compressed: bool) -> bool:
    """Whether the HWP stores a script beyond Hancom's default declarations. `Scripts/DefaultJScript` is a series of
    length-prefixed UTF-16 strings (raw deflate when the document is compressed); `JScriptVersion` is bookkeeping. Any
    other script storage, or one we cannot read, counts as a script."""
    import zlib
    for entry in ole.listdir():
        if entry[0] != "Scripts" or entry == ["Scripts", "JScriptVersion"]:
            continue
        if entry != ["Scripts", "DefaultJScript"]:
            return True
        try:
            data = ole.openstream(entry).read()
            data = zlib.decompress(data, -15) if compressed else data
            texts, at = [], 0
            while at + 4 <= len(data):
                (length,) = struct.unpack("<I", data[at:at + 4])
                if length == 0xFFFFFFFF:
                    break
                texts.append(data[at + 4:at + 4 + 2 * length].decode("utf-16-le"))
                at += 4 + 2 * length
        except (zlib.error, UnicodeDecodeError, OSError):
            return True
        code = "\n".join(texts)
        for declaration in _DEFAULT_SCRIPT:
            code = code.replace(declaration, "")
        if code.strip():
            return True
    return False


def _script_code(data: bytes) -> bool:
    """Whether an HWPX script part holds code beyond Hancom's default declarations. Parts are text (UTF-8, or UTF-16
    with a byte-order mark); a part we cannot decode counts as code."""
    try:
        text = data.decode("utf-16") if data[:2] in (b"\xff\xfe", b"\xfe\xff") else data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return True
    for declaration in _DEFAULT_SCRIPT:
        text = text.replace(declaration, "")
    return bool(text.strip())


def formatinfo(path: str) -> dict:
    """Sniffed format and file version, whether it matches the extension, and whether it stores scripts (S1/S4)."""
    ext = os.path.splitext(path)[1].lower().lstrip(".")
    found = sniff(path)
    # hasScripts stays None (not scanned) for anything that is not an HWP or HWPX document.
    info: dict = {"format": found, "extension": ext, "mismatch": found != ext, "version": None, "hasScripts": None}
    if found == "hwp":
        import olefile
        with olefile.OleFileIO(path) as ole:
            header = ole.openstream("FileHeader").read(40)
            revision, build, minor, major = header[32:36]
            (flags,) = struct.unpack("<I", header[36:40])
            info.update(version=f"{major}.{minor}.{build}.{revision}", major=major, compressed=bool(flags & 1),
                        encrypted=bool(flags & 2), distribution=bool(flags & 4),
                        scriptStorages=["/".join(entry) for entry in ole.listdir() if entry[0] == "Scripts"],
                        hasScripts=_hwp_has_scripts(ole, compressed=bool(flags & 1)))
    elif found == "hwpx":
        with zipfile.ZipFile(path) as archive:
            names = archive.namelist()
            info["scriptStorages"] = [name for name in names if name.startswith("Scripts/")]
            info["hasScripts"] = any(_script_code(archive.read(name)) for name in info["scriptStorages"])
            if "version.xml" in names:
                from xml.etree import ElementTree
                try:
                    attrs = ElementTree.fromstring(archive.read("version.xml")).attrib
                    parts = [attrs.get(key) for key in ("major", "minor", "micro", "buildNumber")]
                    info["version"] = ".".join(part for part in parts if part is not None) or None
                    info["application"] = attrs.get("application")
                except ElementTree.ParseError:
                    info["versionError"] = "version.xml is not XML"
            else:
                info["versionError"] = "no version.xml"
    return info
