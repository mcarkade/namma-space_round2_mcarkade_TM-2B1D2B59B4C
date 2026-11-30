"""Put a scene in metres from the taped height between floors, or from the taped camera height.

align.py levels the model and gives it a first scale. On shiny floors its camera-height scale is
unreliable: the floor found under a camera can be the mirror image of the floor, so the camera looks
too high and the model too small. The taped height between floors does not have that problem:

  1. Each floor's camera plane is the median height of the cameras in its floor videos. The phone is
     held the same way on every floor, so the gap between two planes is the height between those floors.
  2. One uniform scale makes the gaps match the taped floor-to-floor heights (stairs risers x steps).
     A uniform scale keeps the stairs in proportion; nothing is stretched.
  3. Each floor surface is the densest band of points 0.9-1.9 m under that floor's cameras. The model is
     shifted so the lowest floor is at y = 0, and the camera height is the plane-to-surface distance.
  4. The camera heights of all floors must agree within 10%. If they do not, the floors were mapped at
     different sizes; the scene is left unchanged and the script exits with code 3.

A single floor has no stairs, so there is no floor-to-floor height. Its scale comes from the taped camera
height (camera_height_cm, floor to lens with the phone held as when filming): one uniform scale makes the
camera plane that height above the floor surface. Without a taped camera height the script stops; it
never assumes one.

The measurements file also names the floors (floor_names, keyed by the floor codes in the video names).
Rewrites <scene>/sparse in place, updates alignment.json and writes scale.json.

    python pipeline/scale.py --scene work/runs/office/sfm/scene --frames-json work/runs/office/frames.json \
        --measurements capture/measurements.json
"""
import argparse
import sys
from pathlib import Path

import numpy as np
import pycolmap
from scipy.spatial import cKDTree

from common import log, read_json, write_json
from folders import floor_number, floor_pair, parse

UNDER = (0.9, 1.9)   # m under the lens where the floor of a hand-held phone can be
BIN = 0.02
MAX_HEIGHT_SPREAD = 0.10   # camera heights of the floors may differ by this fraction
FLOORS_DISAGREE = 3        # exit code: run.py maps again from the same matches


def taped_spacing(meas):
    """{(lower floor number, upper floor number): metres} from the stairs entries (mean riser x steps)."""
    out = {}
    for s in meas.get("stairs", []):
        a, b = floor_pair(s["between"])
        risers = [r for r in s.get("riser_cm") or [] if r]
        if not risers or not s.get("steps"):
            raise SystemExit(f"stairs {s['between']}: the measurements file needs riser_cm and steps")
        out[tuple(sorted((a, b)))] = float(np.mean(risers)) * s["steps"] / 100
    return out


def floor_surface(points, cams):
    """Height of the densest band of points under the cameras."""
    cy = float(np.median(cams[:, 1]))
    d, _ = cKDTree(cams[:, [0, 2]]).query(points[:, [0, 2]])
    m = (d < 0.6) & (points[:, 1] > cy - UNDER[1]) & (points[:, 1] < cy - UNDER[0])
    if m.sum() < 50:
        raise SystemExit("Too few points under the floor cameras to find the floor surface.")
    h, e = np.histogram(points[m, 1], bins=np.arange(cy - UNDER[1], cy - UNDER[0] + BIN, BIN))
    peak = e[int(np.argmax(h))] + BIN / 2
    return float(np.median(points[m & (np.abs(points[:, 1] - peak) < 0.05), 1]))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scene", type=Path, required=True, help="aligned scene folder (sparse/ and alignment.json)")
    ap.add_argument("--frames-json", type=Path, required=True)
    ap.add_argument("--measurements", type=Path, required=True)
    args = ap.parse_args()

    meas = read_json(args.measurements)
    names = {floor_number(k): v for k, v in (meas.get("floor_names") or {}).items()}
    spacing = taped_spacing(meas)
    align = read_json(args.scene / "alignment.json")
    rec = pycolmap.Reconstruction(args.scene / "sparse")
    folder = {f["name"]: f.get("folder") for f in read_json(args.frames_json)["frames"]}
    floor_of = {n: parse(f)[1] for n, f in folder.items() if f and parse(f)[0] == "floor"}
    floors = sorted(set(floor_of.values()))
    missing = [f"floor{n}" for n in floors if n not in names]
    if missing:
        raise SystemExit(f"floor_names in {args.measurements} has no name for {', '.join(missing)}")

    def cams(k):
        return np.array([im.projection_center() for im in rec.images.values()
                         if im.has_pose and floor_of.get(im.name) == k])

    plane = {f: float(np.median(cams(f)[:, 1])) for f in floors}
    pairs = [(a, b) for a, b in zip(floors, floors[1:]) if (a, b) in spacing]
    if len(floors) > 1 and not pairs:
        raise SystemExit(f"No taped floor-to-floor height between adjacent floors; add a stairs entry.")
    taped_cam = meas.get("camera_height_cm")
    if taped_cam is not None and not (np.isfinite(taped_cam) and taped_cam > 0):
        raise SystemExit(f"camera_height_cm in {args.measurements} must be a positive number")
    if pairs:
        k = sum(spacing[p] for p in pairs) / sum(plane[b] - plane[a] for a, b in pairs)
    elif taped_cam:
        # One floor: scale so the camera plane is the taped camera height above the floor surface.
        pts = np.array([p.xyz for p in rec.points3D.values()])
        k = taped_cam / 100 / (plane[floors[0]] - floor_surface(pts, cams(floors[0])))
    else:
        raise SystemExit("One floor and no stairs: there is no floor-to-floor height, so the scale must come "
                         f"from the taped camera height. Add camera_height_cm to {args.measurements}.")
    rec.transform(pycolmap.Sim3d(k, pycolmap.Rotation3d(np.eye(3)), np.zeros(3)))

    points = np.array([p.xyz for p in rec.points3D.values()])
    surface = {f: floor_surface(points, cams(f)) for f in floors}
    base = surface[floors[0]]
    rec.transform(pycolmap.Sim3d(1.0, pycolmap.Rotation3d(np.eye(3)), np.array([0.0, -base, 0.0])))

    if not pairs:
        # The floor band is found again at the new scale and can move by a bin; one more uniform scale about
        # the floor (now y = 0) puts the camera plane exactly the taped height above it.
        k2 = taped_cam / 100 / float(np.median(cams(floors[0])[:, 1]))
        rec.transform(pycolmap.Sim3d(k2, pycolmap.Rotation3d(np.eye(3)), np.zeros(3)))
        k, base = k * k2, base * k2
        surface = {f: base for f in floors}   # level 0
    plane = {f: float(np.median(cams(f)[:, 1])) for f in floors}
    level = {f: surface[f] - base for f in floors}
    cam_h = {f: plane[f] - level[f] for f in floors}
    spread = max(cam_h.values()) / min(cam_h.values())
    if spread > 1 + MAX_HEIGHT_SPREAD:
        # The phone is held the same way on every floor. Camera heights that disagree mean the mapper
        # joined floors reconstructed at different sizes (or bent one), so the model is not usable.
        log("Camera height per floor: " + ", ".join(f"{names[f]} {h:.3f} m" for f, h in cam_h.items())
            + f". They differ by {100 * (spread - 1):.0f}%: the floors were reconstructed at different sizes.")
        sys.exit(FLOORS_DISAGREE)
    rec.write(args.scene / "sparse")
    checks = [{"what": f"{names[a]} to {names[b]}, floor surfaces", "taped_m": round(spacing[(a, b)], 3),
               "model_m": round(level[b] - level[a], 3)} for a, b in pairs]
    if taped_cam and pairs:
        checks.append({"what": "camera height (not a scale input)", "taped_m": taped_cam / 100,
                       "model_m": round(float(np.mean(list(cam_h.values()))), 3)})
    for c in checks:
        c["error_pct"] = round(100 * (c["model_m"] / c["taped_m"] - 1), 1)
        log(f"{c['what']}: {c['model_m']:.3f} m in the model, {c['taped_m']:.3f} m measured ({c['error_pct']:+.1f}%)")

    c = np.array([im.projection_center() for im in rec.images.values() if im.has_pose])
    align["scale_to_metres"] *= k
    align["camera_height_m"] = round(float(np.mean(list(cam_h.values()))), 3)
    align["floors"] = [{"y": round(level[f], 3), "cameras": int(len(cams(f))), "folder": f"floor{f}", "name": names[f]}
                       for f in floors]
    spawn = k * np.array(align["spawn"]["position"], dtype=float) - [0.0, base, 0.0]
    spawn[1] = 0.0
    align["spawn"]["position"] = [round(float(x), 3) for x in spawn]
    align["bounds"] = {"min": [round(float(x), 3) for x in c.min(0) - 1.5],
                       "max": [round(float(x), 3) for x in c.max(0) + 1.5]}
    write_json(args.scene / "alignment.json", align)
    write_json(args.scene / "scale.json", {
        "scale_factor": k,
        "camera_height_m": {names[f]: round(h, 3) for f, h in cam_h.items()},
        "floor_levels_m": {names[f]: round(level[f], 3) for f in floors},
        "checks": checks})
    log(f"Scaled x{k:.4f}; floors at {[round(level[f], 3) for f in floors]} m; camera height "
        + ", ".join(f"{h:.3f}" for h in cam_h.values()) + " m")


if __name__ == "__main__":
    main()
