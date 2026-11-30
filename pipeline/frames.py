"""Stage 1: pick sharp, evenly spaced frames from one or more capture videos.

Each video is decoded once at a few times the target rate. In every window of
1/target seconds the sharpest frame (variance of the Laplacian) is kept, so
motion-blurred frames are skipped without leaving gaps. Kept frames that are
still blurred are reported using a no-reference blur score that, unlike the
Laplacian, does not mistake a plain wall for blur. HDR (HLG or PQ) video
is tone-mapped to SDR. Frames are named c<clip>_<index>.jpg so that sorting by
name keeps each clip in time order, which the sequential matcher relies on.
"""
import argparse
import json
import subprocess
from pathlib import Path

import cv2
import numpy as np

from common import ffmpeg, ffprobe, log, video_inputs, write_json

HDR_TRANSFERS = {"arib-std-b67", "smpte2084"}
CANDIDATES_PER_WINDOW = 4
BLUR_WIDTH = 960      # the blur score is measured at this width so its threshold is resolution independent
BLUR_LIMIT = 0.55     # about 5 px of motion blur at 960 px wide; sharp phone frames score 0.25 to 0.5


def probe(path):
    out = subprocess.run(
        [ffprobe(), "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,avg_frame_rate,color_transfer:stream_side_data=rotation:format=duration",
         "-of", "json", str(path)],
        capture_output=True, text=True, check=True).stdout
    info = json.loads(out)
    s = info["streams"][0]
    num, den = (int(x) for x in s["avg_frame_rate"].split("/"))
    rotation = 0
    for sd in s.get("side_data_list", []):
        rotation = int(sd.get("rotation", 0))
    w, h = s["width"], s["height"]
    if rotation % 180:
        w, h = h, w
    return {"width": w, "height": h, "fps": num / den if den else 0.0,
            "duration": float(info["format"]["duration"]),
            "hdr": s.get("color_transfer") in HDR_TRANSFERS}


def sharpness(rgb):
    small = cv2.resize(rgb, (rgb.shape[1] // 2, rgb.shape[0] // 2), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_32F).var())


def blur_score(rgb):
    """Crete-Roffet re-blur score in [0, 1]: how little the image changes when blurred further (higher = blurrier)."""
    scale = BLUR_WIDTH / rgb.shape[1]
    g = cv2.cvtColor(cv2.resize(rgb, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA),
                     cv2.COLOR_RGB2GRAY).astype(np.float32)
    worst = 0.0
    for axis, ksize in ((0, (1, 9)), (1, (9, 1))):
        d_img = np.abs(np.diff(g, axis=axis))
        d_blur = np.abs(np.diff(cv2.blur(g, ksize), axis=axis))
        total = d_img.sum()
        if total > 0:
            worst = max(worst, float((total - np.maximum(0, d_img - d_blur).sum()) / total))
    return worst


def parse_dense(specs):
    """--dense R04_FF_Corridor=200-225@10 -> {"R04_FF_Corridor": [(200.0, 225.0, 10.0)]}: stretches of a
    video (seconds) sampled at a higher rate, for places the matcher loses: a turn close to a wall, a
    dark landing. Frames stay in time order, so the sequential matcher still follows the walk."""
    out = {}
    for s in specs or []:
        stem, rest = s.split("=", 1)
        span, rate = rest.split("@")
        a, b = (float(x) for x in span.split("-"))
        out.setdefault(stem, []).append((a, b, float(rate)))
    return out


def extract_clip(video, clip, out_dir, fps, width, dense=()):
    info = probe(video)
    if info["height"] > info["width"]:
        log(f"WARNING: {video.name} is portrait. Landscape gives the reconstruction a wider view.")
    w = min(width, info["width"])
    h = int(round(info["height"] * w / info["width"] / 2)) * 2
    top = max([fps] + [r for _, _, r in dense])
    rate = top * CANDIDATES_PER_WINDOW

    def window_of(t):   # one kept frame per window; windows are shorter inside the dense stretches
        for i, (a, b, r) in enumerate(dense):
            if a <= t < b:
                return (i + 1, int(t * r))
        return (0, int(t * fps))
    for a, b, r in dense:
        log(f"{video.name}: {r:g} frames per second from {a:g} s to {b:g} s")
    filters = [f"fps={rate}"]
    if info["hdr"]:
        log(f"{video.name}: HDR video, tone-mapping to SDR")
        filters += ["zscale=t=linear:npl=100", "format=gbrpf32le", "zscale=p=bt709",
                    "tonemap=hable:desat=0", "zscale=t=bt709:m=bt709:r=tv"]
    filters += [f"scale={w}:{h}:flags=lanczos", "format=rgb24"]
    # Software decoding: CUDA decoding under WSL2 sometimes failed part-way through a clip
    # (CUDA_ERROR_ILLEGAL_ADDRESS) while ffmpeg still exited 0, silently dropping the rest of the clip.
    cmd = [ffmpeg(), "-v", "error", "-i", str(video),
           "-vf", ",".join(filters), "-f", "rawvideo", "-"]
    log(f"{video.name}: {info['duration']:.0f} s at {info['fps']:.0f} fps, keeping {fps} sharp frames per second at {w}x{h}")

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    frame_bytes = w * h * 3
    kept, best, best_score, n = [], None, -1.0, 0

    def flush():
        if best is not None:
            name = f"c{clip:02d}_{len(kept):05d}.jpg"
            cv2.imwrite(str(out_dir / name), cv2.cvtColor(best, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95])
            kept.append({"name": name, "clip": clip, "time": round(best_time, 3), "sharpness": round(best_score, 1),
                         "blur": round(blur_score(best), 3)})

    window = window_of(0.0)
    best_time = 0.0
    while True:
        buf = proc.stdout.read(frame_bytes)
        if len(buf) < frame_bytes:
            break
        t = n / rate
        if window_of(t) != window:
            flush()
            window, best, best_score = window_of(t), None, -1.0
        rgb = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
        s = sharpness(rgb)
        if s > best_score:
            best, best_score, best_time = rgb.copy(), s, t
        n += 1
    flush()
    if proc.wait() != 0:
        raise SystemExit(f"ffmpeg could not decode {video}")
    if n / rate < info["duration"] - 1.0:
        raise SystemExit(f"ffmpeg stopped at {n / rate:.1f} s of {info['duration']:.1f} s in {video}")
    return kept


def blurry_spans(frames, fps):
    """Return (clip, start, end) time spans of at least a second where even the sharpest frames are blurred."""
    spans, cur = [], None
    for f in frames:
        bad = f["blur"] > BLUR_LIMIT
        if bad and cur and cur[0] == f["clip"] and f["time"] - cur[2] <= 1.5 / fps:
            cur[2] = f["time"]
        elif bad:
            if cur:
                spans.append(cur)
            cur = [f["clip"], f["time"], f["time"]]
    if cur:
        spans.append(cur)
    return [s for s in spans if s[2] - s[1] >= 1.0]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("inputs", nargs="+", type=Path, help="videos, or a folder of them, in capture order")
    ap.add_argument("--out", type=Path, required=True, help="output folder for frames")
    ap.add_argument("--fps", type=float, default=6.0, help="frames kept per second of video (default 6)")
    ap.add_argument("--width", type=int, default=1920, help="frame width in pixels (default 1920)")
    ap.add_argument("--dense", action="append", metavar="VIDEO=START-END@FPS",
                    help="sample a stretch of one video (by file stem, times in seconds) at a higher rate; repeatable")
    args = ap.parse_args()
    dense = parse_dense(args.dense)

    inputs = video_inputs(args.inputs)
    files = [Path(p) for p, _ in inputs]
    if not files:
        raise SystemExit("No videos found.")
    args.out.mkdir(parents=True, exist_ok=True)
    for old in list(args.out.glob("c*_*.jpg")):
        old.unlink()

    # Videos named like R01_GF_Corridor.mp4 / R05_Stairs_GF-FF.mp4 take floor1 / stairs1-2 (folders.py).
    from folders import video_folder
    named = {f: video_folder(f.stem) for f in files}
    if not all(named.values()):
        raise SystemExit("Name every video R<nn>_<floor>_<Room> or R<nn>_Stairs_<from>-<to>: "
                         + ", ".join(f.name for f, v in named.items() if not v))
    stairs = [v for v in named.values() if v.startswith("stairs")]
    if len(stairs) != len(set(stairs)):
        raise SystemExit("Two videos of the same stairs in the same direction; keep one per direction.")
    for f, v in named.items():
        log(f"{f.name}: {v}")
    unknown = set(dense) - {f.stem for f in files}
    if unknown:
        raise SystemExit(f"--dense names no input video: {', '.join(sorted(unknown))}")
    frames = []
    for clip, video in enumerate(files, 1):
        frames += extract_clip(video, clip, args.out, args.fps, args.width, dense.get(video.stem, ()))
    for fr in frames:
        fr["folder"] = named[files[fr["clip"] - 1]]
    spans = blurry_spans(frames, args.fps)
    for clip, a, b in spans:
        log(f"Blurry: clip {clip} from {a // 60:.0f}:{a % 60:04.1f} to {b // 60:.0f}:{b % 60:04.1f}")
    write_json(args.out.parent / "frames.json", {
        "videos": inputs, "fps": args.fps, "width": args.width, "dense": args.dense or [],
        "frames": frames, "blurry_spans": spans})
    log(f"Kept {len(frames)} frames from {len(files)} file(s) in {args.out}")


if __name__ == "__main__":
    main()
