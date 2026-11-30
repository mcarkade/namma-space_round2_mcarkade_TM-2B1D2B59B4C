# Namma Space viewer

First-person web viewer for a Gaussian-splat reconstruction of a multi-floor building.
three.js + [Spark](https://sparkjs.dev) (`@sparkjsdev/spark`), plain ES modules, built with Vite.
Zero install for the visitor: a static site, WebGL2, WASD + mouse (arrow keys walk and turn).

## Run

```
npm ci
node tools/make_test_scene.mjs   # synthetic two-floor house -> public/scenes/test-house/
npm run dev                      # http://127.0.0.1:5173/
npm test                         # navigation and movement tests (node --test)
npm run build                    # static site in dist/ (base './', works from any sub-path)
npm run preview
```

URL options: `?scene=<id>` (default: first entry of `public/scenes/index.json`),
`?debug=1` (FPS, frame time, position, layer), `?lock=0` (drag look without mouse capture),
`?lod=0` (disable Spark LoD), `?power=low` (ask the browser for the integrated GPU),
`?tour=1` (after Start, play the supplied tour hands-free with place controls hidden).
If no tour file is available, the viewer opens for normal exploration. The default scene
is the synthetic test house. Development can open any local scene with `?scene=<id>`.
Production builds ship the scenes listed in `public/scenes/index.json`.

## Publishing a new build

From `viewer/`, run this with Node 24, viewer dependencies installed, and an authenticated
GitHub CLI. Use a new output path. The release must have `<id>.zip` and its published
`SHA256SUMS`. ZIP extraction uses Windows `tar.exe` or `unzip` on macOS and Linux.

```sh
node tools/stage_release.mjs --repo <owner/repo> --release <tag> --scene <id> --name "<display name>" --out <dir>
```

Omit `--repo` to use the GitHub repository for the current checkout. The build contains one scene. The report and 24 path views go in `<dir>-qa/`.
Path views need Chrome and `tour.json`. Use `--skip-views` to omit them.
Use `--pois-from <tag>` to use a checksummed `pois.json` from a release for the same
scene. If no POIs are packaged, the report records that route checks were skipped.

Deployment is a separate approved step. Once approved, run `vercel deploy --prod <out>`.

## Find and label places

- Select **Navigation** or press **/** to search by name, alias, category or floor. Use the arrow keys to select a
  result and **Enter** for directions, or choose **Go there** to jump next to it.
- Click or tap any place label or map pin to open its details. With the mouse captured,
  aim at the label and click or press **E**. The card shows its floor and distance. Choose
  **Directions** to walk there or **Go there** to teleport.
- Press **M** for the full map and use the tabs to change floors. Scroll to zoom and drag to pan.
  Click or tap open floor to set a walking waypoint. The map marks the route endpoint in blue.
  Close the map to follow the blue line, which replaces the dotted filmed path during a route.
- The cyan line marks the walking route. The panel shows remaining distance, estimated
  walking time at 1.3 m/s and the next floor change. Routes update when you leave the line.
  **Clear** or **X** removes the route. **Esc** pauses or resumes and keeps active directions.
  Reaching the destination within 1 m clears the route automatically. If the destination is
  unreachable, the route ends at the closest reachable grid cell.
- Place editing is for authors. Open the viewer with `?edit=1`, then press **T** to edit places. **Add POI here** starts at your feet. To place it at the
  crosshair, aim at a nearby floor before opening the editor. Select an existing place
  to rename, move or delete it. **Paste names** adds unplaced entries one per line.
  Select and place each entry when you reach its location.
- Edits are stored per scene in the current browser. Export downloads the full edited
  list as `pois.json`. Import replaces that scene's local list. If browser storage is
  blocked, edits last for the current visit and can still be exported.

Run `node tools/check_routes.mjs public/scenes/<id>` after exporting the scene's
`pois.json`. It tests all ordered pairs of placed destinations and checks body
clearance along each route against the walkable grid. Run the routes in the
viewer as well to check that the grid matches the visible rooms and obstacles.

## Scene contract

`public/scenes/index.json` is `[{"id": "...", "name": "..."}]`. A scene is the folder
`public/scenes/<id>/` containing:

- `manifest.json`: `name`, `splat` (`.spz` or `.ply`), optional `splatQuaternion [x,y,z,w]`
  (applied to the splat mesh), `eyeHeight`, `spawn {position (feet), yaw}`, `floors [{name,y}]`,
  `nav {file, origin [x0,z0], cell, width, depth, layers}`, `bounds`.
  Optional `storeySplats ["storey1.spz", "storey2.spz", ...]`, one per entry of `floors`, each
  trained on that storey in the shared frame: the viewer then loads these instead of `splat` and
  shows the walker's storey. The floor changes only when the feet are within 30% of the floor
  spacing of another floor's level, so a half-landing does not flicker between storeys.
  Optional `notices [{text, floor, position [x, footY, z]}]`: signs drawn in the scene, such as
  stairs that lead out of the captured floors. They are not places: not searchable, not routed to.
- the splat file (keep each file under 100 MB).
- `nav.bin`: Int16 little-endian, no header, index `layer*(D*W) + row*W + col`, value = walkable
  floor height in millimetres (world Y), `-32768` = not walkable. Column runs along +X, row along +Z,
  cell centre `x = x0 + (col+0.5)*cell`, `z = z0 + (row+0.5)*cell`.
- optional `tour.json`: `{step, points: [[x, eyeY, z, yaw, pitch], ...]}`, points `step` metres apart:
  the filmed path. The viewer draws it as a dotted line on the floor (menu: **Walking path**) and
  puts a walker that is boxed in on every side back on its nearest point.
- optional `pois.json`: an array of places. IDs are stable and unique within a scene.
  Categories are `room`, `zone`, `item` and `facility`. Position is `[x, footY, z]` in
  metres and `floor` is the zero-based index in the manifest's `floors` array. An
  unplaced entry has both `position` and `floor` set to `null`.

```json
[
  {
    "id": "reading-room",
    "name": "Reading Room",
    "category": "room",
    "aliases": ["library"],
    "position": [3.15, 3.05, 2.2],
    "floor": 1
  }
]
```

World frame: metres, +Y up, yaw 0 looks toward -Z. A valid `nav` grid is required for walking. Missing or corrupt navigation shows a loading error.

### Movement rules (`src/nav.js`)

Controls: WASD or arrows to move, mouse to look, Shift to walk faster, Esc to pause,
and M for the map. The pause card has Resume and mouse sensitivity. Phones use a left
thumb joystick and right thumb look. Quality adapts automatically.

At the target position every layer is looked up and the walkable height **nearest the current foot
height** is taken, provided it is at most 0.30 m higher or lower. If none qualifies the move is
blocked. The 0.11 m body radius is checked against cell rectangles at the exact foot position. Small
substeps prevent tunnelling, wall contacts remove the blocked motion, and the remaining motion
slides along the wall. Velocity easing starts and stops promptly without resetting on wall contact.

Authoring note for the pipeline: because the nearest surface wins, ground cells **under a staircase**
should be marked not walkable (no headroom), otherwise the player can walk under the stairs instead of
climbing them.

## Layout

```
src/nav.js        pure grid logic (no three.js / DOM), unit-tested
src/route.js      layered A* with walking clearances and line-of-sight smoothing
src/route-worker.js  runs route searches away from the render loop
src/pois.js       per-scene edits, import/export and fuzzy search
src/wayfinding.js  floor ribbons, projected pins and route progress
src/navigation-ui.js  search, POI cards and editing dialog
src/player.js    look, smoothed velocity, nav movement, critically damped eye height
src/input.js     keyboard, pointer-lock look, touch joystick + drag look
src/minimap.js   per-level offscreen canvas, corner map, large map, walking waypoints
src/scene.js     manifest, nav.bin, byte-progress download, clean errors
src/quality.js   GPU-based automatic quality with frame-time adaptation
src/main.js      renderer, Spark, state machine (loading / menu / playing / paused / map)
tools/make_test_scene.mjs   fixture generator (also self-checks that the stairs are walkable)
tools/e2e.mjs               Playwright run against the fixture (needs the dev server)
```

With Chrome installed and the dev server running, use
`node tools/e2e.mjs http://127.0.0.1:5173/ --headless`. Omit `--headless` for a
visible browser. Playwright is installed with the viewer's development dependencies.
