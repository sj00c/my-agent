"""Office form engine: inspect / fill a received form (hwp, hwpx, pptx, xlsx) in place, and preview it.

usage:
  engine.py inspect FILE                       -> JSON {format, fonts, fontCompat, slots, outline}
  engine.py fill FILE OUT [--preview DIR]      -> stdin {"edits": [...]}; JSON {ok, applied, failed, verify, fit, fontCompat, previews}
  engine.py preview FILE DIR                   -> JSON {previews: [png paths], note}
  engine.py contentcheck DRAFT OTHER --expect JSON   -> same-reader content equality (content_check.py); {parse_error} if OTHER is unreadable
  engine.py pdftext PDF_OR_TXT --draft DRAFT --expect JSON -> the draft sequence in Hancom's PDF text (PDFKit text file on a Mac)
  engine.py formatinfo FILE                    -> JSON {format, extension, mismatch, version, hasScripts}

Formats are handled by hwp5_patch / hwpx_patch / ooxml_patch (same inspect/fill contract). Filling never rewrites the
document: only edited text changes, so fonts, cell sizes, merges and page setup stay exactly as in the form.

Previews: on a Mac, Hancom's window capture, PowerPoint (AppleScript -> PDF -> pdftoppm) and Quick Look for xlsx; on
Windows, Hancom / PowerPoint / Excel through COM (pywin32, or comtypes) export a PDF whose first pages pypdfium2 renders.
"""
from __future__ import annotations

import contextlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import content_check  # noqa: E402
import fonts  # noqa: E402

WINDOWS = sys.platform == "win32"
HANCOM_APP = "Hancom Office HWP"
if WINDOWS:  # inside appCacheDir() of server/files.ts
    CACHE_DIR = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~\\AppData\\Local"), "My-bot", "office-form")
else:
    CACHE_DIR = os.path.join(os.path.expanduser("~/Library/Caches"), "mybot-office-form")
PDFTOPPM = shutil.which("pdftoppm") or "/opt/homebrew/bin/pdftoppm"
PREVIEW_PAGES = 6


def module_for(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".hwp":
        import hwp5_patch as module
    elif ext == ".hwpx":
        import hwpx_patch as module
    elif ext in (".pptx", ".xlsx"):
        import ooxml_patch as module
    else:
        raise SystemExit(f"unsupported file type {ext}: hwp, hwpx, pptx, xlsx")
    return module


def run(command, timeout):
    if WINDOWS:  # no console window flashes; tool output is in the OEM code page
        return subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=timeout,
                              creationflags=subprocess.CREATE_NO_WINDOW)
    return subprocess.run(command, capture_output=True, text=True, timeout=timeout)


@contextlib.contextmanager
def exclusive(name):
    """One preview per app at a time across engine processes (a lock file in CACHE_DIR)."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    with open(os.path.join(CACHE_DIR, name), "w") as lock:
        if WINDOWS:
            import msvcrt
            while True:
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)  # retries for ~10 s, then raises
                    break
                except OSError:
                    continue
            try:
                yield
            finally:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield


def winid_binary():
    """Compiles winid.swift once into the cache (Xcode command line tools)."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    binary = os.path.join(CACHE_DIR, "winid")
    source = os.path.join(HERE, "winid.swift")
    if not os.path.exists(binary) or os.path.getmtime(binary) < os.path.getmtime(source):
        result = run(["swiftc", "-O", "-o", binary, source], 180)
        if result.returncode != 0:
            raise RuntimeError("window capture helper did not build: " + result.stderr[-300:])
    return binary


def hancom_running():
    return run(["pgrep", "-xq", HANCOM_APP], 10).returncode == 0


SCREEN_PERMISSION = ("화면 캡처 권한이 없어 미리보기를 찍지 못함: 시스템 설정 → 개인정보 보호 및 보안 → 화면 및 시스템 오디오 녹음에서 "
                     "My-bot을 허용하고 앱을 다시 켜야 함")


def preview_hancom(path, out_dir):
    """Page 1 as Hancom itself renders it: open a staged copy in the background (no focus change), capture its window,
    quit. The copy lives under /tmp because Hancom deletes the folder of a document it opened from $TMPDIR on quit.
    Skipped while the user has Hancom open, because quitting would close their documents."""
    with exclusive("hancom.lock"):
        if hancom_running():
            return [], "한글이 이미 열려 있어(사용 중) 한글 렌더 미리보기는 건너뜀: 파일 구조 검사만 함"
        binary = winid_binary()
        stage = tempfile.mkdtemp(prefix="mybot-hancom-preview-", dir="/tmp")
        source = os.path.join(stage, "preview" + os.path.splitext(path)[1].lower())
        shutil.copyfile(path, source)
        shots, note = [], "한글 창을 찾지 못해 렌더 미리보기 없음"
        try:
            run(["open", "-g", "-a", HANCOM_APP, source], 30)
            window = ""
            deadline = time.time() + 25
            while time.time() < deadline:
                time.sleep(1.5)
                window = run([binary, "Hancom", "한글"], 10).stdout.strip()
                if window:
                    time.sleep(3)  # let the first page finish drawing
                    break
            if window:
                raw = os.path.join(stage, "raw.png")
                run(["screencapture", "-x", "-o", "-l", window, raw], 20)
                if not os.path.exists(raw):
                    note = SCREEN_PERMISSION
                else:
                    shot = os.path.join(out_dir, "page1.png")
                    run(["sips", "-Z", "1600", raw, "--out", shot], 30)
                    if os.path.exists(shot):
                        shots, note = [shot], "한글(Mac)로 연 첫 쪽 화면"
        finally:
            run(["osascript", "-e", f'tell application "{HANCOM_APP}" to quit saving no'], 20)
            for _ in range(20):
                if not hancom_running():
                    break
                time.sleep(0.5)
            shutil.rmtree(stage, ignore_errors=True)
        return shots, note


def frontmost_app():
    """Bundle id of the frontmost app via LaunchServices (no Automation permission needed, unlike System Events)."""
    front = run(["lsappinfo", "front"], 10).stdout.strip()
    info = run(["lsappinfo", "info", "-only", "bundleid", front], 10).stdout if front else ""
    match = re.search(r'"CFBundleIdentifier"\s*=\s*"([^"]+)"', info)
    return match.group(1) if match else ""


def preview_pptx(path, out_dir, pages=6):
    """PPTX as Microsoft PowerPoint for Mac renders it: AppleScript opens a staged copy, saves it as PDF and closes only
    that presentation (PowerPoint stays open if the user had it open), then PDF -> PNG; the previously frontmost app is
    brought back. Staged inside PowerPoint's own sandbox container, which it may always read and write, so Office never
    shows a "grant file access" prompt."""
    app = "Microsoft PowerPoint"
    container = os.path.expanduser("~/Library/Containers/com.microsoft.Powerpoint/Data/tmp")
    os.makedirs(container, exist_ok=True)
    stage = tempfile.mkdtemp(prefix="mybot-office-preview-", dir=container)
    previous = frontmost_app()
    running = run(["pgrep", "-xq", app], 10).returncode == 0
    try:
        name = f"preview-{os.path.basename(stage)}.pptx"
        source = os.path.join(stage, name)
        shutil.copyfile(path, source)
        pdf = os.path.join(stage, "render.pdf")
        script = [
            "with timeout of 90 seconds",
            f'tell application "{app}"',
            f'open POSIX file "{source}"',
            f'save (first presentation whose name is "{name}") in POSIX file "{pdf}" as save as PDF',
            f'close (first presentation whose name is "{name}") saving no',
            "end tell",
            "end timeout",
        ]
        result = run(["osascript", *sum((["-e", line] for line in script), [])], 150)
        if result.returncode != 0:
            run(["osascript", "-e", f'tell application "{app}" to close (every presentation whose name is "{name}") saving no'], 20)
        if not running:
            run(["osascript", "-e", f'tell application "{app}" to quit saving no'], 30)
        if previous and previous != "com.microsoft.Powerpoint":
            run(["open", "-b", previous], 10)
        if not os.path.exists(pdf):
            return [], f"{app} PDF 변환 실패: " + (result.stderr or result.stdout)[-200:]
        prefix = os.path.join(out_dir, "page")
        run([PDFTOPPM, "-png", "-r", "70", "-f", "1", "-l", str(pages), pdf, prefix], 120)
        shots = sorted(os.path.join(out_dir, n) for n in os.listdir(out_dir) if n.startswith("page") and n.endswith(".png"))
        return shots, f"{app}(Mac)로 렌더한 화면"
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def preview_quicklook(path, out_dir):
    """XLSX via macOS Quick Look (background). Excel for Mac can stop on a modal "set up a printer" alert when exporting
    PDF, so it is not driven here; this is a rough table view, not Excel's page layout."""
    run(["qlmanage", "-t", "-s", "1400", "-o", out_dir, path], 60)
    shots = [os.path.join(out_dir, n) for n in os.listdir(out_dir) if n.endswith(".png")]
    return shots, "Quick Look로 본 대략적인 화면(Excel 인쇄 배치는 아님)"


# --- Windows: Hancom / PowerPoint / Excel through COM export a PDF; pypdfium2 renders its first pages. -------------

PREVIEW_TIMEOUT = 100  # seconds an app may take before the preview gives up (the engine itself is stopped at 240 s)
HWP_PROGID = "HWPFrame.HwpObject"
# Hancom's SetMessageBoxMode: how its own message boxes answer themselves in an unattended run. OK (MB_OK), OK
# (OK/Cancel), Ignore (Abort/Retry/Ignore), No (Yes/No/Cancel, e.g. "save changes?"), Yes (Yes/No, e.g. "open a
# document from a newer version?"), Cancel (Retry/Cancel). Only a staged copy is ever open, so no answer loses work.
HWP_MESSAGE_BOX_MODE = 0x00000001 | 0x00000010 | 0x00000400 | 0x00002000 | 0x00010000 | 0x00200000
HWP_MODULES_KEY = r"Software\HNC\HwpAutomation\Modules"
HANCOM_SECURITY_HELP = ("확인 창 없이 쓰려면 한컴디벨로퍼(developer.hancom.com)의 보안 모듈 FilePathCheckerModuleExample.dll을 받아 "
                        "레지스트리 HKCU\\" + HWP_MODULES_KEY + "에 문자열 값 FilePathCheckerModuleExample = DLL 전체 경로로 등록")


class PreviewUnavailable(Exception):
    """A missing app or Python package; the message is the note given instead of a preview."""


def pdf_to_pngs(pdf, out_dir, pages=PREVIEW_PAGES, long_side=1400):
    """The first `pages` pages of `pdf` as page-N.png, the longer side `long_side` pixels (pypdfium2 + Pillow)."""
    try:
        import pypdfium2 as pdfium
    except ImportError:
        raise PreviewUnavailable("PDF를 그림으로 바꿀 pypdfium2가 없어 미리보기 없음: python -m pip install pypdfium2") from None
    document = pdfium.PdfDocument(pdf)
    shots = []
    try:
        for number in range(min(pages, len(document))):
            page = document[number]
            try:
                width, height = page.get_size()
                image = page.render(scale=long_side / max(width, height, 1.0)).to_pil()
            finally:
                page.close()
            shot = os.path.join(out_dir, f"page-{number + 1}.png")
            image.save(shot)
            shots.append(shot)
    finally:
        document.close()  # Windows keeps the file locked while it is open
    return shots


@contextlib.contextmanager
def staged(path):
    """(private copy of the document, where its PDF goes) in a fresh folder under CACHE_DIR, removed afterwards."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    stage = tempfile.mkdtemp(prefix="preview-", dir=CACHE_DIR)
    try:
        source = os.path.join(stage, "preview" + os.path.splitext(path)[1].lower())
        shutil.copyfile(path, source)
        yield source, os.path.join(stage, "render.pdf")
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def com_factory():
    """Creates the COM object of a ProgID: pywin32's DispatchEx (a new local server process where the app allows
    several), else comtypes."""
    try:
        import pythoncom
        import win32com.client
        pythoncom.CoInitialize()
        return win32com.client.DispatchEx
    except ImportError:
        pass
    try:
        import comtypes.client
    except ImportError:
        raise PreviewUnavailable("한글·Office를 다룰 pywin32가 없어 렌더 미리보기 없음: python -m pip install pywin32") from None
    return lambda progid: comtypes.client.CreateObject(progid, dynamic=True)


def com_registered(progid):
    import winreg
    try:
        winreg.CloseKey(winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, progid + "\\CLSID"))
        return True
    except OSError:
        return False


def parse_tasklist(text, image):
    """PIDs from `tasklist /FO CSV /NH` rows ("image","pid",...) whose image name is `image`."""
    import csv
    return {int(row[1]) for row in csv.reader(text.splitlines())
            if len(row) > 1 and row[0].lower() == image.lower() and row[1].strip().isdigit()}


def win_pids(image):
    return parse_tasklist(run(["tasklist", "/FI", f"IMAGENAME eq {image}", "/FO", "CSV", "/NH"], 30).stdout, image)


class Watchdog:
    """Ends the app process this preview started once it stops answering (a dialog nobody sees blocks every COM call),
    so a fill never hangs on its preview. Kills only the one process that appeared after `before` — never the user's."""

    def __init__(self, image, before, seconds=PREVIEW_TIMEOUT):
        self.image, self.before, self.fired = image, before, False
        self.timer = threading.Timer(seconds, self._fire)
        self.timer.daemon = True
        self.timer.start()

    def _fire(self):
        started = win_pids(self.image) - self.before
        if len(started) == 1:
            self.fired = True
            run(["taskkill", "/PID", str(started.pop()), "/T", "/F"], 30)

    def cancel(self):
        self.timer.cancel()


def pick_security_module(names):
    """The registered file-path checker to hand to RegisterModule("FilePathCheckDLL", name), or None."""
    for preferred in ("FilePathCheckerModuleExample", "FilePathCheckerModule"):
        if preferred in names:
            return preferred
    return next((name for name in names if "filepath" in name.lower()), None)


def hancom_security_module():
    """Value names under HKCU\\Software\\HNC\\HwpAutomation\\Modules whose DLL exists (Hancom's documented way to let
    automation open files without the "allow access?" prompt), narrowed by pick_security_module."""
    import winreg
    names = []
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, HWP_MODULES_KEY) as key:
            for number in range(winreg.QueryInfoKey(key)[1]):
                name, value, kind = winreg.EnumValue(key, number)
                if kind in (winreg.REG_SZ, winreg.REG_EXPAND_SZ) and os.path.isfile(os.path.expandvars(str(value))):
                    names.append(name)
    except OSError:
        return None
    return pick_security_module(names)


def preview_hancom_windows(path, out_dir):
    """Hancom for Windows through its automation object: a new hidden Hwp.exe of our own opens a staged copy, saves it
    as PDF (all pages) and quits. If the object attached to the user's running Hancom instead of starting a new
    process, nothing is opened and their windows are left alone."""
    if not com_registered(HWP_PROGID):
        return [], "한글(한컴오피스)이 설치되어 있지 않아 한글 렌더 미리보기 없음: 파일 구조 검사만 함"
    create = com_factory()
    with exclusive("hancom.lock"), staged(path) as (source, pdf):
        before = win_pids("Hwp.exe")
        watchdog = Watchdog("Hwp.exe", before)
        hwp, owned, secured = None, False, False
        try:
            hwp = create(HWP_PROGID)
            owned = bool(win_pids("Hwp.exe") - before)
            if not owned:
                return [], "실행 중인 한글에 연결되어(사용 중) 한글 렌더 미리보기는 건너뜀: 파일 구조 검사만 함"
            module = hancom_security_module()
            secured = bool(module) and bool(hwp.RegisterModule("FilePathCheckDLL", module))
            with contextlib.suppress(Exception):
                hwp.XHwpWindows.Item(0).Visible = False
            hwp.SetMessageBoxMode(HWP_MESSAGE_BOX_MODE)
            if not hwp.Open(source, "", "forceopen:true;suspendpassword:true;versionwarning:false"):
                return [], "한글이 파일을 열지 못해 한글 렌더 미리보기 없음"
            if not hwp.SaveAs(pdf, "PDF", "") or not os.path.exists(pdf):
                return [], "한글 PDF 저장에 실패해 한글 렌더 미리보기 없음"
        except Exception:
            if watchdog.fired:
                return [], "한글이 응답하지 않아(파일 접근 확인 창 등) 미리보기를 멈춤. " + HANCOM_SECURITY_HELP
            raise
        finally:
            watchdog.cancel()
            if hwp is not None and owned:
                with contextlib.suppress(Exception):
                    hwp.Clear(1)  # discard: the staged copy is never saved
                with contextlib.suppress(Exception):
                    hwp.Quit()
            hwp = None
        note = "한글(Windows)로 렌더한 화면"
        if not secured:
            note += " (한글 보안 모듈이 등록되지 않아 '파일 접근 허용' 확인 창이 뜰 수 있음. " + HANCOM_SECURITY_HELP + ")"
        return pdf_to_pngs(pdf, out_dir), note


def preview_powerpoint_windows(path, out_dir):
    """PowerPoint for Windows (one instance per user): opens a staged copy read-only without a window, saves it as PDF
    and closes only that presentation; PowerPoint quits afterwards only if it was not running before."""
    if not com_registered("PowerPoint.Application"):
        return [], "PowerPoint가 설치되어 있지 않아 렌더 미리보기 없음: 파일 구조 검사만 함"
    create = com_factory()
    with exclusive("powerpoint.lock"), staged(path) as (source, pdf):
        before = win_pids("POWERPNT.EXE")
        watchdog = Watchdog("POWERPNT.EXE", before)
        app = presentation = None
        try:
            app = create("PowerPoint.Application")
            presentation = app.Presentations.Open(source, -1, 0, 0)  # ReadOnly, Untitled=False, WithWindow=False
            presentation.SaveAs(pdf, 32)  # ppSaveAsPDF
        except Exception:
            if watchdog.fired:
                return [], "PowerPoint가 응답하지 않아 미리보기를 멈춤"
            raise
        finally:
            watchdog.cancel()
            if presentation is not None:
                with contextlib.suppress(Exception):
                    presentation.Close()
            if app is not None and not before:
                with contextlib.suppress(Exception):
                    if app.Presentations.Count == 0:
                        app.Quit()
            app = presentation = None
        if not os.path.exists(pdf):
            return [], "PowerPoint PDF 변환 실패"
        return pdf_to_pngs(pdf, out_dir), "PowerPoint(Windows)로 렌더한 화면"


def preview_excel_windows(path, out_dir):
    """Excel for Windows: a new hidden Excel instance of our own (macros disabled, links not updated) opens a staged
    copy read-only, exports the workbook's print layout as PDF and quits."""
    if not com_registered("Excel.Application"):
        return [], "Excel이 설치되어 있지 않아 렌더 미리보기 없음: 파일 구조 검사만 함"
    create = com_factory()
    with exclusive("excel.lock"), staged(path) as (source, pdf):
        before = win_pids("EXCEL.EXE")
        watchdog = Watchdog("EXCEL.EXE", before)
        app = book = None
        owned = False
        try:
            app = create("Excel.Application")
            owned = bool(win_pids("EXCEL.EXE") - before)
            if not owned:
                return [], "실행 중인 Excel에 연결되어 렌더 미리보기는 건너뜀: 파일 구조 검사만 함"
            app.Visible = False
            app.DisplayAlerts = False
            app.ScreenUpdating = False
            app.AskToUpdateLinks = False
            app.AutomationSecurity = 3  # msoAutomationSecurityForceDisable: never run macros
            book = app.Workbooks.Open(source, 0, True)  # UpdateLinks=0, ReadOnly
            book.ExportAsFixedFormat(0, pdf)  # xlTypePDF, every sheet as printed
        except Exception:
            if watchdog.fired:
                return [], "Excel이 응답하지 않아 미리보기를 멈춤"
            raise
        finally:
            watchdog.cancel()
            if book is not None:
                with contextlib.suppress(Exception):
                    book.Close(False)
            if app is not None and owned:
                with contextlib.suppress(Exception):
                    app.Quit()
            app = book = None
        if not os.path.exists(pdf):
            return [], "Excel PDF 변환 실패(프린터가 하나도 없으면 실패할 수 있음)"
        return pdf_to_pngs(pdf, out_dir), "Excel(Windows) 인쇄 배치로 렌더한 화면"


def preview(path, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    ext = os.path.splitext(path)[1].lower()
    try:
        if WINDOWS and ext in (".hwp", ".hwpx"):
            shots, note = preview_hancom_windows(path, out_dir)
        elif WINDOWS and ext == ".pptx":
            shots, note = preview_powerpoint_windows(path, out_dir)
        elif WINDOWS:
            shots, note = preview_excel_windows(path, out_dir)
        elif ext in (".hwp", ".hwpx"):
            shots, note = preview_hancom(path, out_dir)
        elif ext == ".pptx":
            shots, note = preview_pptx(path, out_dir)
        else:
            shots, note = preview_quicklook(path, out_dir)
    except PreviewUnavailable as missing:
        shots, note = [], str(missing)
    except Exception as error:  # a preview failure never fails the fill itself
        shots, note = [], f"미리보기 실패: {error}"
    return {"previews": shots, "note": note}


def fit_report(applied):
    report = []
    for item in applied:
        if item.get("op") not in ("set", "insert_after") or not item.get("lines"):
            continue
        result = fonts.fit(item["lines"], item.get("font"), item.get("box"), item.get("lineSpacing"))
        if result:
            report.append({"id": item.get("id"), **result})
    return report


def option(name, raw=False):
    """Value after *name* on the command line: a JSON object (an empty one when absent), or the raw string."""
    if name not in sys.argv[3:]:
        return None if raw else {}
    value = sys.argv[sys.argv.index(name, 3) + 1]
    return value if raw else json.loads(value)


def pdf_text(path):
    """Text of Hancom's PDF: a text file the Mac helper extracted with PDFKit, or the PDF itself through pypdfium2."""
    if path.lower().endswith(".txt"):
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    import pypdfium2 as pdfium
    document = pdfium.PdfDocument(path)
    try:
        return "\n".join(page.get_textpage().get_text_range() for page in document)
    finally:
        document.close()


def main():
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    command, path = sys.argv[1], sys.argv[2]
    if command == "inspect":
        result = module_for(path).inspect(path)
        result["fontCompat"] = fonts.compat(result.get("fonts") or [])
    elif command == "fill":
        if len(sys.argv) < 4:
            raise SystemExit(__doc__)
        out = sys.argv[3]
        edits = json.loads(sys.stdin.read()).get("edits") or []
        result = module_for(path).fill(path, out, edits)
        if result.get("ok") and os.path.splitext(out)[1].lower() in (".hwp", ".hwpx"):
            scripts = content_check.formatinfo(out)["hasScripts"]
            result["hasScripts"] = True if scripts is None else scripts  # unscannable: assume a script
        if result.get("ok"):
            applied = result.get("applied") or []
            result["fit"] = fit_report(applied)
            # Only the fonts the written text uses, and only those with a problem: the form's other fonts are the
            # sender's and were reported by inspect.
            used = {(item.get("font") or {}).get("name") for item in applied}
            result["fontCompat"] = [entry for entry in fonts.compat(used) if entry.get("warning")]
            if "--preview" in sys.argv:
                result["preview"] = preview(out, sys.argv[sys.argv.index("--preview") + 1])
    elif command == "preview":
        if len(sys.argv) < 4:
            raise SystemExit(__doc__)
        result = preview(path, sys.argv[3])
    elif command == "contentcheck":
        if len(sys.argv) < 4:
            raise SystemExit(__doc__)
        try:
            result = content_check.contentcheck(path, sys.argv[3], option("--expect"), lambda file: module_for(path).inspect(file))
        except content_check.CrossFormat as error:
            raise SystemExit(str(error)) from None
    elif command == "pdftext":
        draft = option("--draft", raw=True)
        if not draft:
            raise SystemExit(__doc__)
        result = content_check.pdftext(pdf_text(path), draft, option("--expect"), lambda file: module_for(draft).inspect(file))
    elif command == "formatinfo":
        result = content_check.formatinfo(path)
    else:
        raise SystemExit(__doc__)
    sys.stdout.write(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
