"""Namma Space: phone video in, walkable web scene out.

    python pipeline/run.py raw_capture/R*.MOV --measurements measurements.json --id office --name "Office"
    python pipeline/run.py raw_capture/R*.MOV --id office --check     # quick on-site check, camera poses only

Videos are named by floor: R<nn>_<floor>_<Room> and R<nn>_Stairs_<from>-<to> (see folders.py). The
measurements file is the taped survey. The floor-to-floor height sets the scale; a single floor takes it
from the taped camera height. The file also names the floors. Each floor is trained on its own and the
walkable map is built over all of them.

Stages: frames -> sfm -> align -> scale -> train -> nav -> export, then the walkcheck, the scale checks
against taped lengths (checks.py) and report.json in the run folder. The camera paths are checked for
jumps before training (foldcheck.py). Each stage writes its results under --work (default
work/runs/<id>) and is skipped next time if its output exists, so an interrupted run carries on where
it stopped. Different clips or --fps start again from frames. --redo STAGE reruns that stage and
everything after it.

Exit codes: 2 wrong arguments or an incomplete survey, 3 floors mapped at different sizes, 4 a camera
path jumps, otherwise the failing stage's own code.

--check stops after camera poses at low resolution and reports the parts of the capture (clip and time)
that are blurry, could not be placed or jump, so they can be filmed again before leaving the site.
"""
import argparse
import json
import platform
import shutil
import subprocess
import sys
import time
from pathlib import Path

from common import REPO, WORK, log, read_json, remove, run, video_inputs, write_json

PY = sys.executable
HERE = Path(__file__).resolve().parent
STAGES = ["frames", "sfm", "align", "scale", "train", "nav", "export"]
MINUTES = {}   # stage -> minutes, for report.json
PROVISIONAL_HEIGHT = 1.30   # m; only the starting scale, replaced by the survey
TRAIN_FPS = 3.0   # frames per second of video kept for training; poses use more so neighbours overlap


def stage(name, args, done, cmd):
    """Run a stage unless its output exists. Once a stage runs, every later stage runs too."""
    forced = args.ran or (args.redo and STAGES.index(name) >= STAGES.index(args.redo))
    if done.exists() and not forced:
        log(f"{name}: already done ({done})")
        return
    args.ran = True
    log(f"=== {name} ===")
    t = time.time()
    run([PY, HERE / f"{cmd[0]}.py", *cmd[1:]], args.work / "pipeline.log")
    MINUTES[name] = MINUTES.get(name, 0) + (time.time() - t) / 60
    log(f"{name} took {(time.time() - t) / 60:.1f} min")


def forced(args, name):
    return args.ran or (args.redo and STAGES.index(name) >= STAGES.index(args.redo))


def check_survey(ap, args):
    """Refuse a capture the survey cannot scale, before hours of processing. No height is assumed."""
    from folders import floor_number
    if not args.measurements:
        ap.error("--measurements (the taped survey) is needed")
    meas = read_json(args.measurements)
    names = {f"floor{floor_number(k)}" for k in meas.get("floor_names") or {}}
    if missing := [f for f in args.floors if f not in names]:
        ap.error(f"floor_names in {args.measurements} has no name for {', '.join(missing)}")
    if len(args.floors) < 2 and not meas.get("camera_height_cm"):
        ap.error(f"one floor has no floor-to-floor height: add the taped camera_height_cm to {args.measurements}")


def check_paths(w, scene, frames_json):
    """Stop before training if a camera path jumps."""
    run([PY, HERE / "foldcheck.py", "--scene", scene, "--frames-json", frames_json,
         "--out", w / "path_check.json"], w / "pipeline.log")


def train_floors(args, w, train_args):
    """One Gaussian model per floor (each with the stairs that touch it), merged for the walkable map."""
    merged = w / "train" / "point_cloud.ply"
    if merged.exists() and not forced(args, "train"):
        log(f"train: already done ({merged})")
        return
    if forced(args, "train"):
        for d in [w / "train", *w.glob("storey*")]:
            remove(d)
    args.ran = True
    t = time.time()
    log("=== train (one model per floor) ===")
    run([PY, HERE / "storeys.py", "split", "--run", w], w / "pipeline.log")
    for scene in storey_dirs(w, "scene"):
        out = scene.parent / "train"
        cmd = [PY, HERE / "train.py", "--scene", scene, "--out", out, *train_args]
        if (out / "point_cloud.ply").exists():
            continue
        if (out / "checkpoint.pt").exists():
            cmd += ["--resume", out / "checkpoint.pt"]
        s = time.time()
        run(cmd, w / "pipeline.log")
        MINUTES[f"train {scene.parent.name}"] = (time.time() - s) / 60
    run([PY, HERE / "storeys.py", "merge", "--run", w], w / "pipeline.log")
    run([PY, HERE / "storeys.py", "eval", "--run", w], w / "pipeline.log")
    MINUTES["train"] = (time.time() - t) / 60
    log(f"train took {MINUTES['train']:.1f} min")


def storey_dirs(w, sub):
    return sorted((d / sub for d in w.glob("storey*") if (d / sub).exists()), key=lambda p: int(p.parent.name[6:]))


def walkcheck(scene_dir, out):
    """The viewer's own collision code walks the exported map from the spawn point."""
    node = shutil.which("node")
    if not node:
        raise SystemExit("node is needed for the walkcheck")
    subprocess.run([node, str(HERE / "walkcheck.mjs"), str(scene_dir), str(out)], check=True,
                   stdout=subprocess.DEVNULL)
    return read_json(out)


def hardware():
    gpu = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"],
                         capture_output=True, text=True).stdout.strip() if shutil.which("nvidia-smi") else "none"
    return {"gpu": gpu, "cpu": platform.processor() or platform.machine(), "python": platform.python_version()}


def fmt(t):
    return f"{int(t // 60)}:{t % 60:04.1f}"


def spans(names, by_name):
    """Frame names -> [clip, start, end] stretches, splitting where frames are more than 3 s apart."""
    out, cur = [], None
    for clip, t in sorted((by_name[n]["clip"], by_name[n]["time"]) for n in names if n in by_name):
        if cur and cur[0] == clip and t - cur[2] <= 3.0:
            cur[2] = t
        else:
            if cur:
                out.append(cur)
            cur = [clip, t, t]
    return out + [cur] if cur else out


def shape_report(work, folders, floor_to_floor):
    """Placed is not the same as right: a dark stairwell can be placed at the wrong height. Each stairs
    video must start and end at the camera height of the floors it joins, next to that floor's own
    frames, and the floors must be as far apart as measured. Returns the number of problems."""
    import numpy as np
    import pycolmap
    from folders import parse
    rec = pycolmap.Reconstruction(work / "sfm" / "scene" / "sparse")
    centre = {im.name: im.projection_center() for im in rec.images.values() if im.has_pose}
    plane, floor_xz = {}, {}
    for folder, names in folders.items():
        kind = parse(folder)
        pts = np.array([centre[n] for n in names if n in centre])
        if kind[0] == "floor" and len(pts):
            plane[kind[1]] = float(np.median(pts[:, 1]))
            floor_xz[kind[1]] = pts[:, [0, 2]]
    problems = 0
    for folder, names in folders.items():
        kind = parse(folder)
        if kind[0] != "stairs" or kind[1] not in plane or kind[2] not in plane:
            continue
        placed = [n for n in sorted(names) if n in centre]
        for end, floor, part in (("start", kind[1], placed[:8]), ("end", kind[2], placed[-8:])):
            if not part:
                continue
            p = np.median(np.array([centre[n] for n in part]), axis=0)
            dy = p[1] - plane[floor]
            dxz = float(np.min(np.linalg.norm(floor_xz[floor] - p[[0, 2]], axis=1)))
            bad = abs(dy) > 0.3 or dxz > 1.5
            print(f"{'!' if bad else ' '} {folder} {end}: {dy:+.2f} m from floor{floor}'s camera height, "
                  f"{dxz:.1f} m from its nearest frame" + (". Film this stairs video again, lit and slow." if bad else ""))
            problems += bad
    if floor_to_floor and len(plane) >= 2:
        k = sorted(plane)
        for a, b in zip(k, k[1:]):
            got = plane[b] - plane[a]
            bad = abs(got / floor_to_floor - 1) > 0.10
            print(f"{'!' if bad else ' '} floor{a} to floor{b}: {got:.2f} m in the model against {floor_to_floor:.2f} m "
                  f"measured ({100 * (got / floor_to_floor - 1):+.0f}%)"
                  + (". The stairs are not tied down: film both stairs videos again, lit." if bad else ""))
            problems += bad
    return problems


def check_report(work, floor_to_floor=None):
    frames = read_json(work / "frames.json")
    sfm = read_json(work / "sfm" / "sfm_report.json")
    by_name = {f["name"]: f for f in frames["frames"]}
    others = sfm["other_pieces"]
    elsewhere = {n for piece in others for n in piece}
    def where(clip, a, b):
        return f"clip {clip} {fmt(a)}-{fmt(b)}"
    print("\n================ ON-SITE CHECK ================")
    print(f"Placed {sfm['registered']} of {sfm['images']} frames ({100 * sfm['registered_fraction']:.0f}%) in the main model.")
    problems = 0
    folders = {}
    for f in frames["frames"]:
        if f.get("folder"):
            folders.setdefault(f["folder"], []).append(f["name"])
    lost = set(sfm["unregistered"])
    for folder, names in folders.items():   # each part of the walk must be placed on its own merits
        placed = sum(n not in lost for n in names)
        flag = "!" if placed < 0.95 * len(names) else " "
        print(f"{flag} {folder}: placed {placed} of {len(names)} frames")
        problems += flag == "!"
    if sfm["models"] > 1:
        print(f"! The capture broke into {sfm['models']} pieces that do not connect.")
        problems += 1
    for i, piece in enumerate(others, 2):
        parts = ", ".join(where(c, a, b) for c, a, b in spans(piece, by_name))
        print(f"! Piece {i} ({len(piece)} frames: {parts}) is not joined to the main model. "
              f"Capture a slow, overlapping join from it into an area of the main model.")
    for clip, a, b in spans([n for n in sfm["unregistered"] if n not in elsewhere], by_name):
        if b - a >= 1.0:
            print(f"! {where(clip, a, b)}: could not be placed. Film that area again, slower.")
            problems += 1
    for clip, a, b in frames["blurry_spans"]:
        print(f"! {where(clip, a, b)}: blurry. Retake steadier.")
        problems += 1
    if folders and (work / "sfm" / "scene" / "alignment.json").exists():
        problems += shape_report(work, folders, floor_to_floor)
    if (work / "sfm" / "scene" / "alignment.json").exists():
        from foldcheck import check
        for p in check(work / "sfm" / "scene", work / "frames.json")[1]:
            print(f"! clip {p['clip']} {fmt(p['from_s'])}-{fmt(p['to_s'])}: the camera path jumps {p['metres']} m, so part of "
                  f"the walk is placed wrongly. Film that area again, with a slow turn and more overlap.")
            problems += 1
    ok = sfm["registered_fraction"] >= 0.95 and sfm["models"] == 1
    print("RESULT:", "GOOD - safe to leave." if ok and not problems else "RE-FILM the parts listed above.")
    print("===============================================\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("videos", nargs="+", type=Path, help="capture videos in filming order, or a folder of them")
    ap.add_argument("--id", required=True, help="short scene id, used in the viewer URL")
    ap.add_argument("--name", help="scene name shown in the viewer")
    ap.add_argument("--work", type=Path, help="working folder (default work/runs/<id>)")
    ap.add_argument("--check", action="store_true", help="quick on-site check only")
    ap.add_argument("--redo", choices=STAGES, help="rerun this stage and the ones after it")
    ap.add_argument("--fps", type=float, default=6.0, help="frames per second of video used for camera poses")
    ap.add_argument("--dense", action="append", metavar="VIDEO=START-END@FPS",
                    help="a stretch of one video sampled at a higher rate (see frames.py); repeatable")
    ap.add_argument("--steps", type=int, default=30000)
    ap.add_argument("--cap-max", type=int, default=1500000, help="Gaussian budget (1.5M for 24 GB, 400k for 6 GB)")
    ap.add_argument("--train-max", type=int, default=2000,
                    help="most frames kept for training across all floors (default 2000; about 6 MB of RAM each "
                         "for the floor being trained). Above the cap, frames are thinned evenly")
    ap.add_argument("--data-factor", type=int, default=1, help="training image downscale")
    ap.add_argument("--patch-size", type=int, help="training crop size; 0 forces full images (default: crops only on <=8 GB GPUs)")
    ap.add_argument("--reuse-matches", action="store_true", help="when camera poses run again (--redo sfm), keep the saved "
                    "features and matches and only map again. Mapping is not repeatable, so this can turn out differently")
    ap.add_argument("--grid", action=argparse.BooleanOptionalAction, default=True,
                    help="correct brightness and colour differences between frames during training (default on). "
                         "Without it, a stretch filmed twice at different exposures comes out smeared")
    ap.add_argument("--map-every", type=int, help="map every Nth frame, then place the rest (default 1, and 4 for --check)")
    ap.add_argument("--floor-to-floor", type=float, help="measured height between floors (m); --check compares the model with it")
    ap.add_argument("--measurements", type=Path, help="taped survey (measurements.json): floor-to-floor heights, floor "
                                                      "names and, for a single floor, the camera height")
    args = ap.parse_args()
    from folders import video_folder
    named = {Path(p): video_folder(Path(p).stem) for p, _ in video_inputs(args.videos)}
    if unnamed := [p.name for p, f in named.items() if not f]:
        ap.error(f"name every video R<nn>_<floor>_<Room> or R<nn>_Stairs_<from>-<to>: {', '.join(unnamed)}")
    args.floors = sorted({f for f in named.values() if f.startswith("floor")})
    if not args.check:
        check_survey(ap, args)
    args.ran = False
    args.work = args.work or WORK / "runs" / (args.id + ("_check" if args.check else ""))
    args.work.mkdir(parents=True, exist_ok=True)
    w = args.work
    t0 = time.time()

    images = w / "frames"
    # The check samples as densely as the full run, at half the resolution, so it finds the same breaks.
    width = 960 if args.check else 1920
    old = w / "frames.json"
    o = read_json(old) if old.exists() and not args.redo else None
    if o and [o["videos"], o["fps"], o["width"], o["dense"]] != [video_inputs(args.videos), args.fps, width, args.dense or []]:
        log("The capture or settings differ from the last run here, so starting again from frames.")
        args.redo = "frames"
    dense = [x for d in args.dense or [] for x in ("--dense", d)]
    stage("frames", args, old, ["frames", *args.videos, "--out", images, "--fps", args.fps, "--width", width, *dense])
    args.map_every = args.map_every or (4 if args.check else 1)
    sfm_cmd = ["sfm", "--images", images, "--work", w / "sfm", "--map-every", args.map_every, "--frames-json", old]
    sfm_cmd += (["--max-features", 4096] if args.check else
                ["--train-every", max(1, round(args.fps / TRAIN_FPS)), "--train-max", args.train_max])
    sfm_cmd += ["--reuse-matches"] if args.reuse_matches else []
    stage("sfm", args, w / "sfm" / "sfm_report.json", sfm_cmd)
    scene = w / "sfm" / "scene"
    # Until the survey sets the scale, poses need only be roughly metric.
    stage("align", args, scene / "alignment.json", ["align", "--scene", scene, "--camera-height", PROVISIONAL_HEIGHT,
                                                    "--frames-json", old, "--levels-from-cameras"])
    if args.check:
        check_report(w, args.floor_to_floor)
        return
    train_args = ["--steps", args.steps, "--cap-max", args.cap_max, "--data-factor", args.data_factor, "--lpips", "download"]
    if args.patch_size is not None:
        train_args += ["--patch-size", args.patch_size]
    if args.grid:
        train_args.append("--grid")
    train = w / "train"
    stage("scale", args, scene / "scale.json",
          ["scale", "--scene", scene, "--frames-json", old, "--measurements", args.measurements.resolve()])
    check_paths(w, scene, old)
    train_floors(args, w, train_args)
    splats = ["--storey-splats", *[d / "point_cloud.ply" for d in storey_dirs(w, "train")]]
    stage("nav", args, w / "nav" / "nav.json",
          ["nav", "--splats", train / "point_cloud.ply", "--scene", scene, "--out", w / "nav"])
    out = REPO / "viewer" / "public" / "scenes" / args.id
    stage("export", args, out / "manifest.json",
          ["export", *splats, "--scene", scene, "--nav", w / "nav", "--id", args.id, "--name", args.name or args.id])

    walk = walkcheck(out, w / "walkcheck.json")
    # Scale error against the taped lengths that did not set the scale.
    run([PY, HERE / "checks.py", "--run", w, "--measurements", args.measurements.resolve()], w / "pipeline.log")
    sfm = read_json(w / "sfm" / "sfm_report.json")
    report = {
        "command": " ".join(sys.argv),
        "inputs": [{"file": Path(p).name, "bytes": n} for p, n in video_inputs(args.videos)],
        "hardware": hardware(),
        "minutes": {k: round(v, 1) for k, v in MINUTES.items()},
        "frames_placed": {"placed": sfm["registered"], "of": sfm["images"]},
        "scale": read_json(scene / "scale.json"),
        "scale_error": read_json(w / "checks.json")["checks"],
        "held_out": {d.parent.name: read_json(d / "metrics.json")["neutral"] for d in storey_dirs(w, "train")},
        "walkcheck": {f["name"]: {k: f[k] for k in ("walkable_m2", "body_fits_m2", "walker_reach_m2")}
                      for f in walk["floors"]},
        "walkcheck_stuck_on_floors_m2": walk.get("stuck_on_floors_m2"),
    }
    write_json(w / "report.json", report)
    for f, r in report["walkcheck"].items():
        log(f"walkcheck {f}: walker reaches {r['walker_reach_m2']} m2 of {r['walkable_m2']} m2 walkable")
    log(f"Report: {w / 'report.json'}")
    log(f"Done in {(time.time() - t0) / 60:.0f} min. Open the viewer with ?scene={args.id}")

if __name__ == "__main__":
    main()
