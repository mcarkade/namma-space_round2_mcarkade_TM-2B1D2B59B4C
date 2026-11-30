# Namma Space

Phone video in, photoreal walkable 3D building out. Team mcarkade, Techfest IIT Bombay 2026.

One person films the space with a phone, following a short procedure, and tapes a few lengths. One command turns the videos and the tape measurements into 3D Gaussian-splat models and a walkable map. Visitors explore it in first person in any desktop browser: no install, WASD and mouse, with walls, stairs, floors and a minimap. They can search for a room or item and follow a walking route to it around obstacles and up stairs.

## Prerequisites

- Linux (Ubuntu 22.04 or 24.04, also inside WSL2) with an NVIDIA GPU. 24 GB of GPU memory is what we use; with less, lower `--cap-max` (for example 400000 on 6 GB). Windows works too: [setup/windows.md](setup/windows.md).
- `bash setup/ubuntu.sh`, once. It builds COLMAP 4.2.1 and gsplat 1.5.3, makes the Python 3.12 environment in `../work/env` and installs the viewer (Node 20 or newer).
- Disk: about 15 GB of working files for 15 to 20 minutes of video. Check the free space on the drive itself: under WSL2, `df` shows the limit of the virtual disk, not of the drive that holds it. Time on an RTX 5090 laptop for 15 minutes of two-floor video: two to three hours of camera poses, then about 25 minutes of training per floor.

## Input

1. **Videos**, landscape, one lens, one file per walk, in one folder:
   - `R<nn>_<floor>_<Room>`, for example `R01_GF_Corridor.mov`;
   - `R<nn>_Stairs_<from>-<to>`, one per direction, for example `R05_Stairs_GF-FF.mov`. Start and end it on the floors it joins.
   - Floor codes: `GF`, `FF`, `SF`, `TF`, then `4F`, `5F`, ...; basements `B1`, `B2`, .... Floors are joined only through stairs videos. Lift rides cannot join them.
2. **`measurements.json`**, the tape survey in centimetres. Start from [docs/measurements_template.json](docs/measurements_template.json):
   - `floor_names`: the name shown for each floor code used;
   - `stairs`: for each pair of floors, `riser_cm` (several risers) and `steps`. Mean riser x steps is the floor-to-floor height, and it sets the scale. Optional `flights` and `width_cm` are used as checks;
   - `camera_height_cm`: floor to lens with the phone held as when filming. **A single floor needs it, because its scale comes from nothing else.** With several floors it is only a check;
   - `lengths`: other taped lengths. An entry whose `what` contains "corridor width" is compared with the model.

How to film: [docs/capture_sop.html](docs/capture_sop.html).

## Build

```bash
../work/env/bin/python pipeline/run.py raw_capture/R*.MOV --measurements measurements.json --id office --name "Office"
cd viewer && npm run dev        # http://127.0.0.1:5173/?scene=office
```

Run `--check` before leaving the site. It stops after low-resolution camera poses and names the parts to film again:

```bash
../work/env/bin/python pipeline/run.py raw_capture/R*.MOV --id office --check --floor-to-floor 3.0
```

A run that stops can be started again with the same command and carries on from the last finished stage. `--redo STAGE` repeats a stage and everything after it. **After changing `measurements.json`, use `--redo align`.** `--redo sfm --reuse-matches` maps again from the saved features and matches, which skips most of the time; mapping is not repeatable, so the result can differ.

## Outputs

| Where | What |
|---|---|
| `viewer/public/scenes/<id>/` | the scene the viewer loads: `storey1.spz`, ... (one per floor), `nav.bin`, `manifest.json`, `tour.json` |
| `../work/runs/<id>/report.json` | command, inputs, hardware, minutes per stage, frames placed, scale, scale error, held-out quality, walkcheck |
| `../work/runs/<id>/path_check.json` | jumps found in the camera paths |
| `../work/runs/<id>/walkcheck.json` | how much of each floor the viewer's walker can reach |
| `../work/runs/<id>/checks.json` | taped lengths against the model (lengths that did not set the scale) |

The command stops before training, and exits with 3 if the floors were reconstructed at different sizes, or 4 if a camera path jumps. Both mean the camera poses are wrong. Run it again in a new `--work` folder, or film the named part again.

## Verify

1. The command prints `Done` and exits with 0.
2. `report.json`: frames placed at least 95%; every floor reached in `walkcheck`; `scale_error` small for the lengths you taped.
3. Open the scene and walk each corridor both ways and every staircase.
4. Tests: `for t in folders foldcheck ply nav_seeds; do ../work/env/bin/python pipeline/test_$t.py; done` and `cd viewer && npm test`.

**Sample:** `test/sample/` holds 40 seconds of one room and its survey (a single floor). It checks the installation from video to viewer:

```bash
../work/env/bin/python pipeline/run.py test/sample/R01_FF_CommonRoom.mp4 --measurements test/sample/measurements.json --id sample --name "Sample" --steps 7000
```

## Known limits

- Held-out quality scores every 8th frame. Its neighbours are in training, so the PSNR is optimistic; say so when quoting it.
- A fold whose two ends happen to meet after a long stretch without poses leaves no jump and is not found.
- Camera poses are not repeatable bit for bit: two runs on the same videos can differ.
- `--check` uses a rough scale, so on shiny floors its floor-to-floor figure can read low.
- A skipped floor (GF and SF without FF) is not supported.

## Pipeline

`pipeline/run.py` runs the stages in order. Each stage writes to `../work/runs/<id>/` by default.

| Stage | File | What it does |
|---|---|---|
| frames | `frames.py` | The sharpest frame in every 1/6 s window of each video. HDR is tone-mapped. |
| sfm | `sfm.py` | COLMAP: GPU SIFT features, matching along the walk with loop closure by image retrieval. Floors meet only through the stairs (`folders.py`). Each floor, with its stairs, is mapped incrementally, the floors are merged on the shared stairs frames and everything is adjusted together. Every second placed frame (3 per second of video), thinned evenly to at most 2,000 (`--train-max`), is undistorted for training. |
| align | `align.py` | +Y up, walls along the axes, floor levels from the camera planes, a rough scale. |
| scale | `scale.py` | One uniform scale from the survey. y = 0 is the real floor surface, not its reflection. The floors' camera heights must agree within 10%. |
| (guard) | `foldcheck.py` | Stops before training if a camera path jumps. |
| train | `train.py`, `storeys.py` | gsplat 3D Gaussian splatting, one model per floor: MCMC densification, anti-aliased rasterisation, SH degree 3. A per-frame colour correction (bilateral grid, used only in training; `--no-grid` turns it off) absorbs exposure changes between frames, so a stretch filmed twice comes out clean, not smeared. Every 8th frame is held out and scored. |
| nav | `nav.py` | The walkable map: per-storey 5 cm height grids grown from the walked path over floor splats, stopping at walls and furniture. |
| export | `export.py` | One `.spz` per floor, clipped to a box around the walkable map, plus the map and the manifest. |
| checks | `walkcheck.mjs`, `checks.py` | The viewer's own collision code walks the map; taped lengths are compared with the model. |

## Viewer

`viewer/` is a static site (three.js + Spark, built with Vite). `npm run build` writes `viewer/dist/`, which any static host can serve (we use Vercel). See [viewer/README.md](viewer/README.md) for controls, URL options and the scene format.

## Repository layout

```
docs/       capture procedure and figures
pipeline/   reconstruction stages and run.py
setup/      environment setup
test/       sample video and its survey
viewer/     web viewer
```

Tools, environments and working data live in `../work/`, outside the repository.

## Credits

Built on open-source software. We thank the authors.

| Project | Use | Licence |
|---|---|---|
| [COLMAP](https://colmap.github.io) | camera poses and sparse reconstruction | BSD-3-Clause |
| [gsplat](https://github.com/nerfstudio-project/gsplat) | Gaussian-splat rasterisation and MCMC strategy; `train.py` and `bilagrid.py` adapt its examples | Apache-2.0 |
| [Spark](https://sparkjs.dev) | splat rendering in the browser and SPZ encoding | MIT |
| [three.js](https://threejs.org) | WebGL scene graph | MIT |
| [PyTorch](https://pytorch.org), NumPy, SciPy, OpenCV, pycolmap, torchmetrics | training and processing | BSD / Apache / MIT |
| [FFmpeg](https://ffmpeg.org) | video decoding | GPL (Ubuntu build) |

See [tool versions and licences](docs/licences.md) and the [project licence](LICENSE).

Methods: 3D Gaussian Splatting (Kerbl et al., SIGGRAPH 2023); 3DGS as MCMC (Kheradmand et al., NeurIPS 2024); bilateral grids for appearance (Wang et al., 2024); the Crété-Roffet no-reference blur metric (2007). The bundled test house is synthetic. The sample video is our own capture.
