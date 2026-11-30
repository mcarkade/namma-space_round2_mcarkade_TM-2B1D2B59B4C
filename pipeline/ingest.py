"""Copy a capture off the phone into raw_capture/ and write capture_log.csv.

The phone files are copied byte for byte under their submission names; nothing is converted or
re-saved, and each copy is checked against the original by SHA-256. A names file maps each phone file
to its new name, one per line, with optional notes after a second tab or two spaces:

    IMG_5001.MOV  R01_GF_Corridor
    IMG_5002.MOV  R02_GF_CommonRoom   perimeter, corners, low pass, centre turn
    IMG_5003.MOV  R03_Stairs_GF-FF
    IMG_5010.JPG  FloorPlan_GF        tape measurements L1-L6

The new name keeps the phone's own extension. The log's device, resolution, frame rate, date and
duration come from each file's metadata.

    python pipeline/ingest.py PHONE_FOLDER --names names.txt --out raw_capture
"""
import argparse
import csv
import hashlib
import json
import re
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

from common import ffprobe, log
from folders import FLOOR_CODES

FLOORS = {"GF": "Ground", "FF": "First", "SF": "Second", "TF": "Third"}


def floor_label(code):
    """GF Ground, FF First, ..., 4F 4th, 11F 11th, 22F 22nd, B1 Basement 1."""
    c = code.upper()
    if c in FLOORS:
        return FLOORS[c]
    if c.startswith("B"):
        return f"Basement {int(c[1:])}"
    n = int(c[:-1])
    end = "th" if n % 100 in (11, 12, 13) else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{end}"
COLUMNS = ["file", "room", "floor", "device", "resolution_fps", "exposure_focus_locked", "lighting",
           "capture_date", "duration", "original_phone_filename", "notes"]


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 22), b""):
            h.update(block)
    return h.hexdigest()


def words(camel):
    """CommonRoom -> Common room."""
    parts = re.findall(r"[A-Z][a-z]*|[a-z]+|\d+", camel)
    return " ".join([parts[0]] + [p.lower() for p in parts[1:]]) if parts else camel


def room_and_floor(stem):
    if m := re.fullmatch(rf"R\d+_Stairs_{FLOOR_CODES}-{FLOOR_CODES}(?:_.*)?", stem, re.I):
        return "Staircase", f"{floor_label(m[1])} to {floor_label(m[2])}"
    if m := re.fullmatch(rf"R\d+_{FLOOR_CODES}_(.+)", stem, re.I):
        return words(m[2]), floor_label(m[1])
    if m := re.fullmatch(rf"FloorPlan_{FLOOR_CODES}", stem, re.I):
        return "Floor plan", floor_label(m[1])
    raise SystemExit(f"'{stem}' is not named R<nn>_<floor>_<Room>, R<nn>_Stairs_<from>-<to> or FloorPlan_<floor> "
                     "(floor codes GF, FF, SF, TF, <n>F such as 4F, or B<n> such as B1).")


def probe(path, tz):
    out = json.loads(subprocess.run(
        [ffprobe(), "-v", "error", "-show_entries", "format=duration:format_tags:stream=codec_type,width,height,"
         "avg_frame_rate:stream_side_data=rotation", "-of", "json", str(path)],
        capture_output=True, text=True, check=True).stdout)
    tags = {k.lower(): v for k, v in out.get("format", {}).get("tags", {}).items()}
    make = tags.get("com.apple.quicktime.make") or tags.get("com.android.manufacturer") or ""
    model = tags.get("com.apple.quicktime.model") or tags.get("com.android.model") or ""
    device = " ".join(x for x in (make if make.lower() != "apple" else "", model) if x).strip()
    when = tags.get("com.apple.quicktime.creationdate")
    if when:
        date = when[:10]
    elif tags.get("creation_time"):
        t = datetime.fromisoformat(tags["creation_time"].replace("Z", "+00:00"))
        date = (t.astimezone(timezone(tz))).date().isoformat()
    else:
        date = datetime.fromtimestamp(path.stat().st_mtime).date().isoformat()
    video = next((s for s in out.get("streams", []) if s.get("codec_type") == "video"), None)
    if video is None or "duration" not in out.get("format", {}) or path.suffix.lower() in {".jpg", ".jpeg", ".heic", ".png"}:
        return device, "photo", date, "n/a"
    num, den = (int(x) for x in video["avg_frame_rate"].split("/"))
    fps = round(num / den) if den else 0
    w, h = sorted((video["width"], video["height"]), reverse=True)
    res = "4K" if w >= 3800 else ("1080p" if w >= 1900 else f"{w}x{h}")
    secs = round(float(out["format"]["duration"]))
    return device, f"{res} {fps}fps", date, f"{secs // 60}:{secs % 60:02d}"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("source", type=Path, help="folder with the files copied off the phone")
    ap.add_argument("--names", type=Path, required=True, help="phone file name -> submission name, one per line")
    ap.add_argument("--out", type=Path, required=True, help="raw_capture folder to fill")
    ap.add_argument("--device", help="device name when the files do not record it (some Android phones)")
    ap.add_argument("--lighting", default="daylight + all lights on")
    ap.add_argument("--locked", default="yes", help="exposure and focus locked (yes/no)")
    ap.add_argument("--utc-offset", type=float, default=5.5, help="local time zone for the capture date (hours)")
    args = ap.parse_args()

    tz = timedelta(hours=args.utc_offset)
    args.out.mkdir(parents=True, exist_ok=True)
    rows = []
    for line in args.names.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = re.split(r"\t| {2,}", line.strip(), maxsplit=2)
        if len(parts) < 2:
            raise SystemExit(f"Need '<phone file>  <new name>' on: {line}")
        original, stem = parts[0], Path(parts[1]).stem
        notes = parts[2] if len(parts) > 2 else ""
        src = args.source / original
        if not src.exists():
            raise SystemExit(f"{src} not found")
        room, floor = room_and_floor(stem)
        dst = args.out / (stem + src.suffix)
        if not dst.exists() or dst.stat().st_size != src.stat().st_size:
            shutil.copy2(src, dst)
        if sha256(src) != sha256(dst):
            raise SystemExit(f"{dst.name}: copy differs from {original}")
        device, res, date, duration = probe(dst, tz)
        is_photo = res == "photo"
        rows.append({"file": dst.name, "room": room, "floor": floor, "device": device or args.device or "",
                     "resolution_fps": res, "exposure_focus_locked": "n/a" if is_photo else args.locked,
                     "lighting": "n/a" if is_photo else args.lighting, "capture_date": date, "duration": duration,
                     "original_phone_filename": original, "notes": notes})
        log(f"{original} -> {dst.name}: {res}, {duration}, {device or args.device or 'device unknown'}, checksum OK")
    rows.sort(key=lambda r: (not r["file"].startswith("R"), r["file"]))
    with open(args.out / "capture_log.csv", "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(rows)
    missing = [r["file"] for r in rows if not r["device"]]
    if missing:
        log(f"No device recorded in {', '.join(missing)}; give --device")
    log(f"Wrote {len(rows)} rows to {args.out / 'capture_log.csv'}")


if __name__ == "__main__":
    main()
