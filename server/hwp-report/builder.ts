// Python builder for hwp_report, run as `python3 -c HWP_BUILDER_SCRIPT TEMPLATE.hwpx OUT.hwpx [OUT.hwp]` with the report
// spec as JSON on stdin. Embedded as a string because the bundled dist/server.js would not ship a separate .py file.
//
// Layout: the KIST 개조식 conventions below are enforced (fonts, sizes, line spacing, level indents and exact hanging
// indents computed from the fonts' glyph advances), measured on 52 official KIST reports from the user's mail. The form
// HWPX supplies only what is not a text style: page setup, the title band table and the data-table frame (borders,
// fills). Needs lxml; .hwp is written by python-hwpx's HWP 5.0 writer from the finished HWPX.
export const HWP_BUILDER_SCRIPT = String.raw`"""Writes a KIST 개조식 report (HWPX and/or HWP 5.0) from a spec, on a KIST form.

argv: FORM.hwpx STYLE.json OUT.hwpx [OUT.hwp]. stdin: JSON spec {title, subtitle?, organization?, author?, date, blocks[], references[], printReferences?}.
stdout: JSON {"ok": true, "files": [...]}; failure: message on stderr, exit 1.
"""
import base64
import copy
import datetime
import json
import random
import re
import sys
import zipfile

from lxml import etree

NS = {
    "hp": "http://www.hancom.co.kr/hwpml/2011/paragraph",
    "hh": "http://www.hancom.co.kr/hwpml/2011/head",
    "hc": "http://www.hancom.co.kr/hwpml/2011/core",
    "opf": "http://www.idpf.org/2007/opf/",
}
LANGS = ["hangul", "latin", "hanja", "japanese", "other", "symbol", "user"]
FONTFACE_LANG = {"HANGUL": "hangul", "LATIN": "latin", "HANJA": "hanja", "JAPANESE": "japanese", "OTHER": "other", "SYMBOL": "symbol", "USER": "user"}
MM = 283.465  # HWPUNIT per mm
PT = 100      # HWPUNIT per pt
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳"
# A bullet the writer typed in front of an item; the builder supplies the level's own marker.
MARKER_PREFIX = re.compile(r"^(?:[□■○●◦ㅇ·•▪\-–]|[①-⑳])\s+")
BLANK_PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC")

# ---- Style profile (STYLE.json): page margins, fonts, one entry per paragraph role, glyph advances, citation policy.
# Filled by load_profile(); layout only, never content.
MARGINS_MM = {}
STYLE = {}       # role -> (font face, size, bold, align, line %, left mm, marker, before pt, after pt)
ADVANCE = {}     # font face -> {glyph: advance em}
LEVELS = []      # roles of 개조식 levels, outermost first


def load_profile(path):
    with open(path, encoding="utf-8") as handle:
        profile = json.load(handle)
    fonts = profile["fonts"]
    MARGINS_MM.update(profile["page"]["marginsMm"])
    for role, spec in profile["roles"].items():
        STYLE[role] = (fonts[spec["font"]], spec["size"], spec["bold"], spec["align"], spec["lineSpacing"], spec["leftMm"], spec["marker"], spec["beforePt"], spec["afterPt"])
    for face, glyphs in profile["glyphAdvanceEm"].items():
        if isinstance(glyphs, dict):
            table = {glyph: value for glyph, value in glyphs.items() if glyph != "digit"}
            table.update({digit: glyphs.get("digit", 0.5) for digit in "0123456789"})
            ADVANCE[face] = table
    LEVELS.extend(profile["levels"])
    return profile


def prefix_width_mm(font, size, prefix):
    table = ADVANCE.get(font, {})
    em = sum(0.5 if char == " " else table.get(char, 1.0 if ord(char) >= 0x1100 else 0.5) for char in prefix)
    return em * size * 25.4 / 72


def q(name):
    prefix, tag = name.split(":")
    return "{%s}%s" % (NS[prefix], tag)


def clean(value):
    return CONTROL.sub("", str(value or "")).replace("\r\n", "\n").replace("\r", "\n").strip()


def one_line(value):
    return re.sub(r"\s*\n\s*", " ", clean(value))


def text_of(element):
    return "".join(node.text or "" for node in element.iter(q("hp:t")))


def has(element, name):
    return next(element.iter(q(name)), None) is not None


def strip_layout(element):
    for cache in list(element.iter(q("hp:linesegarray"))):
        cache.getparent().remove(cache)


class Styles:
    """Character and paragraph shapes for the roles in STYLE, appended to the form's header.xml."""

    def __init__(self, header):
        self.header = header
        self.char_list = header.find(".//hh:charProperties", NS)
        self.para_list = header.find(".//hh:paraProperties", NS)
        self.base_char = self.char_list.find("hh:charPr", NS)
        self.base_para = self.para_list.find("hh:paraPr", NS)
        self.fonts = {}
        self.char = {}
        self.para = {}
        for role, (font, size, bold, align, line, left, marker, before, after) in STYLE.items():
            self.char[role] = self.make_char(font, size, bold)
            hang = prefix_width_mm(font, size, marker + " ") if marker else 0.0
            self.para[role] = self.make_para(align, line, left, hang, before, after, keep_next=role in ("heading", "subheading", "caption"))

    def font_ids(self, face):
        if face in self.fonts:
            return self.fonts[face]
        ids = {}
        for fontface in self.header.iter(q("hh:fontface")):
            lang = FONTFACE_LANG.get(fontface.get("lang"))
            if lang is None:
                continue
            fonts = fontface.findall("hh:font", NS)
            found = next((font for font in fonts if font.get("face") == face), None)
            if found is None:
                found = etree.SubElement(fontface, q("hh:font"), id=str(len(fonts)), face=face, type="TTF", isEmbedded="0")
                info = next((font.find("hh:typeInfo", NS) for font in fonts if font.find("hh:typeInfo", NS) is not None), None)
                if info is not None:
                    found.append(copy.deepcopy(info))
                fontface.set("fontCnt", str(len(fonts) + 1))
            ids[lang] = found.get("id")
        self.fonts[face] = ids
        return ids

    def make_char(self, face, size, bold):
        char = copy.deepcopy(self.base_char)
        new_id = str(len(self.char_list.findall("hh:charPr", NS)))
        char.set("id", new_id)
        char.set("height", str(int(size * 100)))
        char.set("textColor", "#000000")
        char.set("shadeColor", "none")
        char.set("useFontSpace", "0")
        char.set("useKerning", "0")
        ids = self.font_ids(face)
        ref = char.find("hh:fontRef", NS)
        for lang in LANGS:
            ref.set(lang, ids.get(lang, ids.get("hangul", "0")))
        for tag, value in (("hh:ratio", "100"), ("hh:spacing", "0"), ("hh:relSz", "100"), ("hh:offset", "0")):
            node = char.find(tag, NS)
            if node is not None:
                for lang in LANGS:
                    node.set(lang, value)
        for tag in ("hh:bold", "hh:italic"):
            for node in char.findall(tag, NS):
                char.remove(node)
        if bold:
            offset = char.find("hh:offset", NS)
            char.insert(list(char).index(offset) + 1 if offset is not None else len(char), etree.Element(q("hh:bold")))
        underline = char.find("hh:underline", NS)
        if underline is not None:
            underline.set("type", "NONE")
        self.char_list.append(char)
        self.char_list.set("itemCnt", str(int(new_id) + 1))
        return new_id

    def make_para(self, align, line, left_mm, hang_mm, before_pt, after_pt, keep_next=False):
        para = copy.deepcopy(self.base_para)
        new_id = str(len(self.para_list.findall("hh:paraPr", NS)))
        para.set("id", new_id)
        para.find("hh:align", NS).set("horizontal", align)
        brk = para.find("hh:breakSetting", NS)
        if brk is not None:
            # Hancom renders breakNonLatinWord="BREAK_WORD" as 어절 wrapping (KEEP_WORD splits Hangul words mid-word);
            # Latin words are never split.
            brk.set("breakLatinWord", "KEEP_WORD")
            brk.set("breakNonLatinWord", "BREAK_WORD")
            brk.set("keepWithNext", "1" if keep_next else "0")
            brk.set("widowOrphan", "0")
        heading = para.find("hh:heading", NS)
        if heading is not None:
            heading.set("type", "NONE")
        # Hanging indent (내어쓰기): Hancom starts the first line at left and wrapped lines |intent| further in, so the
        # wrapped lines begin exactly under the text after "marker + space".
        values = {"intent": -hang_mm * MM, "left": left_mm * MM, "right": 0, "prev": before_pt * PT, "next": after_pt * PT}
        margins = list(para.iter(q("hh:margin")))
        for margin in margins:
            # hp:case holds HWPUNIT values; the hp:default fallback holds them doubled (older readers).
            scale = 2 if margin.getparent().tag == q("hp:default") else 1
            for name, value in values.items():
                node = margin.find("hc:" + name, NS)
                if node is None:
                    node = etree.SubElement(margin, q("hc:" + name), unit="HWPUNIT")
                node.set("value", str(int(round(value * scale))))
        for spacing in para.iter(q("hh:lineSpacing")):
            spacing.set("type", "PERCENT")
            spacing.set("value", str(line))
        self.para_list.append(para)
        self.para_list.set("itemCnt", str(int(new_id) + 1))
        return new_id


def paragraph(styles, role, text, para_role=None):
    p = etree.Element(q("hp:p"), id="0", paraPrIDRef=styles.para[para_role or role], styleIDRef="0", pageBreak="0", columnBreak="0", merged="0")
    run = etree.SubElement(p, q("hp:run"), charPrIDRef=styles.char[role])
    etree.SubElement(run, q("hp:t")).text = text
    return p


def set_cell(styles, cell, lines, role):
    sub_list = cell.find("hp:subList", NS)
    proto = sub_list.find("hp:p", NS)
    for p in sub_list.findall("hp:p", NS):
        sub_list.remove(p)
    for line in lines or [""]:
        p = copy.deepcopy(proto)
        strip_layout(p)
        p.set("paraPrIDRef", styles.para[role])
        for run in p.findall("hp:run", NS):
            p.remove(run)
        run = etree.SubElement(p, q("hp:run"), charPrIDRef=styles.char[role])
        etree.SubElement(run, q("hp:t")).text = line
        sub_list.append(p)


class Form:
    """The form's page setup, title band and data-table frame."""

    def __init__(self, path):
        self.zip = zipfile.ZipFile(path)
        self.section = etree.fromstring(self.zip.read("Contents/section0.xml"))
        self.header = etree.fromstring(self.zip.read("Contents/header.xml"))
        paras = [p for p in self.section if p.tag == q("hp:p")]
        self.title = next((p for p in paras if has(p, "hp:secPr") and has(p, "hp:tbl")), None)
        if self.title is None:
            raise ValueError("form: no title band (first paragraph with page setup and a title table)")
        self.table = next((p for p in paras if p is not self.title and has(p, "hp:tbl") and int(next(p.iter(q("hp:tbl"))).get("colCnt", "1")) >= 2), None)
        if self.table is None:
            raise ValueError("form: no data table")


def column_weight(values):
    longest = max((sum(2 if ord(char) >= 0x1100 else 1 for char in line) for value in values for line in clean(value).split("\n")), default=0)
    return min(max(longest, 8), 60)


def build_table(form, styles, headers, rows, single=False, value_role="td_left"):
    p = copy.deepcopy(form.table)
    strip_layout(p)
    p.set("paraPrIDRef", styles.para["td"])
    table = next(p.iter(q("hp:tbl")))
    trs = table.findall("hp:tr", NS)
    simple = lambda tc: tc.find("hp:cellSpan", NS) is None or (tc.find("hp:cellSpan", NS).get("colSpan") == "1" and tc.find("hp:cellSpan", NS).get("rowSpan") == "1")
    head = next((tc for tc in trs[0].findall("hp:tc", NS) if simple(tc)), trs[0].findall("hp:tc", NS)[0])
    body = [tc for tr in trs[1:] for tc in tr.findall("hp:tc", NS) if simple(tc)] or [head]
    column = lambda tc: tc.find("hp:cellAddr", NS).get("colAddr")
    value_cell = next((tc for tc in body if column(tc) != "0"), body[0])
    label_cell = next((tc for tc in body if column(tc) == "0"), value_cell)
    heights = [int(tc.find("hp:cellSz", NS).get("height")) for tc in body if tc.find("hp:cellSz", NS) is not None]
    row_height = str(min(heights)) if heights else None
    cols = max([len(headers)] + [len(row) for row in rows] + [1])
    size = table.find("hp:sz", NS)
    total = int(size.get("width")) if size is not None else int((210 - 40) * MM)
    weights = [column_weight(([headers[c]] if c < len(headers) else []) + [row[c] if c < len(row) else "" for row in rows]) for c in range(cols)]
    widths = [int(total * weight / sum(weights)) for weight in weights]
    widths[-1] += total - sum(widths)
    for tr in trs:
        table.remove(tr)
    grid = ([headers] if headers else []) + rows
    for r, values in enumerate(grid):
        tr = etree.SubElement(table, q("hp:tr"))
        for c in range(cols):
            value = values[c] if c < len(values) else ""
            is_head = bool(headers) and r == 0
            if is_head:
                proto, role = head, "th"
            elif single:
                proto, role = value_cell, value_role
            elif c == 0 and cols > 1:
                proto, role = label_cell, "td_label"
            else:
                proto, role = value_cell, ("td_left" if len(value) > 14 or "\n" in value else "td")
            tc = copy.deepcopy(proto)
            strip_layout(tc)
            tc.set("header", "1" if is_head else "0")
            addr = tc.find("hp:cellAddr", NS)
            addr.set("colAddr", str(c))
            addr.set("rowAddr", str(r))
            span = tc.find("hp:cellSpan", NS)
            if span is not None:
                span.set("colSpan", "1")
                span.set("rowSpan", "1")
            cell_size = tc.find("hp:cellSz", NS)
            cell_size.set("width", str(widths[c]))
            if row_height and not is_head:
                cell_size.set("height", row_height)
            set_cell(styles, tc, value.split("\n"), role)
            tr.append(tc)
    table.set("rowCnt", str(len(grid)))
    table.set("colCnt", str(cols))
    return p


def add_hyperlink(p, url, char):
    field_id, field_no = str(random.randint(10**9, 2 * 10**9)), str(random.randint(10**8, 9 * 10**8))
    begin_run = etree.SubElement(p, q("hp:run"), charPrIDRef=char)
    begin = etree.SubElement(etree.SubElement(begin_run, q("hp:ctrl")), q("hp:fieldBegin"), id=field_id, type="HYPERLINK", name="", editable="0", dirty="1", zorder="-1", fieldid=field_no, metaTag="")
    params = etree.SubElement(begin, q("hp:parameters"), cnt="6", name="")
    etree.SubElement(params, q("hp:integerParam"), name="Prop").text = "0"
    for name, value in (("Command", url.replace(":", "\\:") + ";1;0;0;"), ("Path", url), ("Category", "HWPHYPERLINK_TYPE_URL"),
                        ("TargetType", "HWPHYPERLINK_TARGET_BOOKMARK"), ("DocOpenType", "HWPHYPERLINK_JUMP_CURRENTTAB")):
        etree.SubElement(params, q("hp:stringParam"), name=name).text = value
    etree.SubElement(etree.SubElement(p, q("hp:run"), charPrIDRef=char), q("hp:t")).text = url
    end_run = etree.SubElement(p, q("hp:run"), charPrIDRef=char)
    etree.SubElement(etree.SubElement(end_run, q("hp:ctrl")), q("hp:fieldEnd"), beginIDRef=field_id, fieldid=field_no)


def info_line(spec):
    """'(2026. 11. 2., 부서)' under the title: date first, then the department."""
    date = one_line(spec.get("date"))
    match = re.match(r"^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?", date)
    if match:
        date = "%s. %d. %d." % (match.group(1), int(match.group(2)), int(match.group(3)))
    who = list(dict.fromkeys(one_line(spec.get(key)) for key in ("organization", "author") if spec.get(key)))
    parts = [part for part in [date] + who if part]
    return f"({', '.join(parts)})" if parts else ""


class Writer:
    def __init__(self, form, styles):
        self.form, self.styles = form, styles
        self.out, self.plain = [], []
        self.page_break = False
        self.sections = 0
        self.depth = 0  # levels taken by the enclosing heading: 1 under a □ subheading
        self.cite = re.compile(r"\s*\[\d+(?:\s*[-,]\s*\d+)*\]") if not SPEC_PRINT_REFS[0] else None

    def text(self, value):
        value = one_line(value)
        return self.cite.sub("", value) if self.cite else value

    def add(self, p, text=""):
        if self.page_break:
            p.set("pageBreak", "1")
            self.page_break = False
        self.out.append(p)
        if text:
            self.plain.append(text)

    def item(self, role, body, marker=None):
        marker = marker if marker is not None else STYLE[role][6]
        text = f"{marker} {body}" if marker else body
        para_role = role
        if marker and marker != STYLE[role][6]:
            # Numbered items: hang under their own marker width.
            font, size, bold, align, line, left, _, before, after = STYLE[role]
            key = f"{role}:{marker}"
            if key not in self.styles.para:
                self.styles.para[key] = self.styles.make_para(align, line, left, prefix_width_mm(font, size, marker + " "), before, after)
            para_role = key
        self.add(paragraph(self.styles, role, text, para_role), text)

    def title(self, spec):
        p = copy.deepcopy(self.form.title)
        strip_layout(p)
        cells = sorted((cell for cell in p.iter(q("hp:tc")) if text_of(cell).strip()), key=lambda cell: -len(text_of(cell)))
        if not cells:
            raise ValueError("form: the title band has no text cell")
        set_cell(self.styles, cells[0], [one_line(spec["title"])], "title")
        # Page setup from the form, margins enforced.
        page = next(p.iter(q("hp:pagePr")), None)
        margin = page.find("hp:margin", NS) if page is not None else None
        if margin is not None:
            for name, value in MARGINS_MM.items():
                margin.set(name, str(int(round(value * MM))))
        self.add(p, one_line(spec["title"]))
        if spec.get("subtitle"):
            self.add(paragraph(self.styles, "info", one_line(spec["subtitle"])), one_line(spec["subtitle"]))
        info = info_line(spec)
        if info:
            self.add(paragraph(self.styles, "info", info), info)

    def heading(self, block):
        level = int(block.get("level") or 1)
        text = re.sub(r"^\s*(?:[IVX]+|\d{1,2}|[가-하]|[①-⑳□○◦ㅇ])[.)]?\s+", "", self.text(block["text"]))
        if level <= 1:
            self.sections += 1
            self.depth = 0
            self.add(paragraph(self.styles, "heading", f"{self.sections}. {text}"), f"{self.sections}. {text}")
        else:
            # A □ subheading takes the first level, so the items under it start one level down (○).
            self.depth = 1
            self.item("subheading", text)

    def line(self, level, text, marker=None):
        """One 개조식 line: ※ / * lines become notes, a leading bullet the writer typed is dropped."""
        text = self.text(text)
        if text.startswith("※"):
            return self.item("note", text[1:].strip())
        if text.startswith("*") and not text.startswith("**"):
            return self.item("star", text[1:].strip())
        text = MARKER_PREFIX.sub("", text)
        self.item(LEVELS[min(self.depth + level, len(LEVELS) - 1)], text, marker)

    def items(self, items, numbered=False, level=0):
        for index, item in enumerate(items, 1):
            text, children = (clean(item), []) if isinstance(item, str) else (clean(item.get("text")), item.get("children") or [])
            self.line(level, text, CIRCLED[(index - 1) % len(CIRCLED)] if numbered and level == 0 else None)
            if children:
                self.items(children, False, level + 1)

    def paragraph(self, block):
        for line in [part.strip() for part in clean(block["text"]).split("\n") if part.strip()]:
            self.line(0, line)

    def quote(self, block):
        self.item("note", "\u201c" + self.text(block["text"]) + "\u201d")

    def table(self, block):
        headers = [self.text(cell) for cell in block.get("headers") or []]
        rows = [[(self.cite.sub("", clean(cell)) if self.cite else clean(cell)) for cell in row] for row in block.get("rows") or []]
        if block.get("caption"):
            caption = "< " + re.sub(r"^[<〈]\s*|\s*[>〉]$", "", self.text(block["caption"])) + " >"
            self.add(paragraph(self.styles, "caption", caption), caption)
        self.add(build_table(self.form, self.styles, headers, rows), "\n".join(" | ".join(row) for row in ([headers] if headers else []) + rows))

    def summary_box(self, block):
        title = self.text(block.get("title") or "요 약")
        marker = STYLE["box"][6]
        lines = [f"{marker} " + MARKER_PREFIX.sub("", self.text(item)) for item in block.get("items") or []]
        self.add(build_table(self.form, self.styles, [title], [["\n".join(lines)]], single=True, value_role="box"), title + "\n" + "\n".join(lines))

    def references(self, refs, heading):
        if not refs or not SPEC_PRINT_REFS[0]:
            return
        self.heading({"text": heading, "level": 1})
        for ref in refs:
            parts = [one_line(ref["publisher"])] if ref.get("publisher") else []
            parts.append(f"\u201c{one_line(ref['title'])}\u201d")
            if ref.get("date"):
                parts.append(one_line(ref["date"]))
            text = f"- [{ref['n']}] " + ", ".join(parts) + (" " + one_line(ref["tag"]) if ref.get("tag") else "") + ", "
            p = paragraph(self.styles, "ref", text)
            add_hyperlink(p, ref["url"], self.styles.char["ref"])
            self.add(p, text + ref["url"])

    def build(self, spec):
        self.title(spec)
        for block in spec.get("blocks") or []:
            kind = block.get("type")
            if kind == "heading":
                self.heading(block)
            elif kind == "paragraph":
                self.paragraph(block)
            elif kind == "bullets":
                self.items(block.get("items") or [])
            elif kind == "numbered":
                self.items(block.get("items") or [], numbered=True)
            elif kind == "table":
                self.table(block)
            elif kind == "quote":
                self.quote(block)
            elif kind == "summary_box":
                self.summary_box(block)
            elif kind == "page_break":
                self.page_break = True
            else:
                raise ValueError(f"unknown block type: {kind}")
        self.references(spec.get("references") or [], spec.get("referencesHeading") or "참고 자료")
        return self.out


# Whether references are printed (inline [n] markers and a 참고 자료 section). Official KIST reports carry neither
# (1 of 118 sampled documents had a bracketed citation), so the default is off; sources are still verified.
SPEC_PRINT_REFS = [False]


def write_hwpx(form, styles, paragraphs, plain, path, spec):
    section = copy.deepcopy(form.section)
    for child in list(section):
        section.remove(child)
    for p in paragraphs:
        section.append(p)
    content = etree.fromstring(form.zip.read("Contents/content.hpf"))
    for item in list(content.iter("{%s}item" % NS["opf"])):
        if (item.get("href") or "").startswith("BinData/"):
            item.getparent().remove(item)
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    who = " ".join(dict.fromkeys(one_line(spec.get(key)) for key in ("organization", "author") if spec.get(key)))
    for node in content.iter("{%s}title" % NS["opf"]):
        node.text = one_line(spec.get("title"))
    for meta in content.iter("{%s}meta" % NS["opf"]):
        name = meta.get("name")
        if name in ("creator", "lastsaveby"):
            meta.text = who or None
        elif name in ("CreatedDate", "ModifiedDate"):
            meta.text = now
        elif name in ("date", "subject", "description", "keyword"):
            meta.text = None
    replaced = {
        "Contents/section0.xml": etree.tostring(section, xml_declaration=True, encoding="UTF-8", standalone=True),
        "Contents/header.xml": etree.tostring(styles.header, xml_declaration=True, encoding="UTF-8", standalone=True),
        "Contents/content.hpf": etree.tostring(content, xml_declaration=True, encoding="UTF-8", standalone=True),
        "Preview/PrvText.txt": "\n".join(plain)[:1024].encode("utf-8"),
        "Preview/PrvImage.png": BLANK_PNG,
    }
    if "settings.xml" in form.zip.namelist():
        replaced["settings.xml"] = re.sub(rb"<ha:CaretPosition [^>]*/>", b'<ha:CaretPosition listIDRef="0" paraIDRef="0" pos="0"/>', form.zip.read("settings.xml"))
    with zipfile.ZipFile(path, "w") as out:
        for info in form.zip.infolist():
            if info.filename.startswith("BinData/") or re.match(r"Contents/section[1-9]\d*\.xml$", info.filename):
                continue
            data = replaced.get(info.filename)
            if data is None:
                data = form.zip.read(info.filename)
            out.writestr(info.filename, data, compress_type=zipfile.ZIP_STORED if info.filename == "mimetype" else zipfile.ZIP_DEFLATED)


def main():
    if len(sys.argv) < 4 or not sys.argv[1].endswith(".hwpx") or not sys.argv[2].endswith(".json") or any(not path.endswith((".hwpx", ".hwp")) for path in sys.argv[3:]):
        raise SystemExit("usage: build.py FORM.hwpx STYLE.json OUT.hwpx [OUT.hwp] < spec.json")
    template, style, outputs = sys.argv[1], sys.argv[2], sys.argv[3:]
    profile = load_profile(style)
    spec = json.loads(sys.stdin.read())
    SPEC_PRINT_REFS[0] = bool(spec.get("printReferences", profile.get("citations", {}).get("printByDefault", False)))
    form = Form(template)
    styles = Styles(form.header)
    writer = Writer(form, styles)
    paragraphs = writer.build(spec)
    hwpx = next((path for path in outputs if path.endswith(".hwpx")), outputs[0] + ".tmp.hwpx")
    write_hwpx(form, styles, paragraphs, writer.plain, hwpx, spec)
    hwp = [path for path in outputs if path.endswith(".hwp")]
    if hwp:
        from hwpx.document import HwpxDocument
        HwpxDocument.open(hwpx).save_to_path(hwp[0])
    if hwpx not in outputs:
        import os
        os.remove(hwpx)
    print(json.dumps({"ok": True, "files": outputs}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:  # noqa: BLE001 - reported to the caller
        sys.stderr.write(f"{type(error).__name__}: {error}\n")
        sys.exit(1)
`;
