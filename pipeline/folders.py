"""One folder per part of the walk: floor1, stairs1-2, floor2, stairs2-1, ...

Identical floors fold onto each other when frames of one are matched with frames of another, so matching
only crosses floors through the stairs. A stairs folder stairsA-B starts on floor A and ends on floor B,
so its first half (in time) belongs to floor A and its second half to floor B. Frames may be matched if
they are on the same floor, or within a few stair steps of each other in one stairs folder (around the
half-landing). The two ends of one flight are on different floors and their landings look alike.

Videos take their folder from the file name (R<nn>_<floor>_<Room>.mp4): R01_GF_Corridor.mp4 is floor1,
R05_Stairs_GF-FF.mp4 is stairs1-2. Floor codes: GF, FF, SF, TF are floors 1 to 4; <n>F is floor n + 1
(4F is floor 5, so 1F is FF); B<n> is a basement, floor 1 - n (B1 is floor0, B2 is floor-1). Stairs are
the only link between floors: a lift ride has no view that ties two floors together. Frames are matched
along the walk and by image retrieval, and `keeper` then drops the pairs this rule does not allow.
"""
import re
from collections import defaultdict

FLOOR = re.compile(r"floor(-?\d+)$")
STAIRS = re.compile(r"stairs(-?\d+)-(-?\d+)$")
STAIR_WINDOW = 8
NAMED_FLOORS = {"GF": 1, "FF": 2, "SF": 3, "TF": 4}
FLOOR_CODES = r"(GF|FF|SF|TF|\d+F|B\d+)"
FLOOR_CODE = re.compile(FLOOR_CODES, re.I)
VIDEO_FLOOR = re.compile(rf"R\d+_{FLOOR_CODES}_.+", re.I)
VIDEO_STAIRS = re.compile(rf"R\d+_Stairs_{FLOOR_CODES}-{FLOOR_CODES}(_.*)?", re.I)


def floor_number(code):
    """Floor number of a floor code: GF 1, FF 2, SF 3, TF 4, <n>F n + 1, B<n> 1 - n."""
    c = code.strip().upper()
    if not FLOOR_CODE.fullmatch(c):
        raise SystemExit(f"'{code}' is not a floor code (GF, FF, SF, TF, <n>F such as 4F, or B<n> such as B1).")
    if c in NAMED_FLOORS:
        return NAMED_FLOORS[c]
    if c.startswith("B"):
        if int(c[1:]) < 1:
            raise SystemExit(f"'{code}': basements are numbered from B1.")
        return 1 - int(c[1:])
    if int(c[:-1]) < 1:
        raise SystemExit(f"'{code}': use GF for the ground floor.")
    return int(c[:-1]) + 1


def floor_pair(between):
    """(a, b) floor numbers of a stairs entry's 'between', such as 'FF-SF' or 'B1-GF'."""
    codes = between.split("-")
    if len(codes) != 2:
        raise SystemExit(f"stairs between '{between}': give two floor codes, such as GF-FF.")
    return floor_number(codes[0]), floor_number(codes[1])


def parse(folder):
    """('floor', n), ('stairs', a, b), or raise for any other name."""
    if m := FLOOR.fullmatch(folder):
        return ("floor", int(m[1]))
    if m := STAIRS.fullmatch(folder):
        return ("stairs", int(m[1]), int(m[2]))
    raise SystemExit(f"Folder '{folder}' is not named floorN or stairsA-B (for example floor1, stairs1-2).")


def video_folder(stem):
    """Folder for a video named like the submission's files, or None: R01_GF_Corridor -> floor1,
    R05_Stairs_GF-FF -> stairs1-2."""
    if m := VIDEO_STAIRS.fullmatch(stem):
        return f"stairs{floor_number(m[1])}-{floor_number(m[2])}"
    if m := VIDEO_FLOOR.fullmatch(stem):
        return f"floor{floor_number(m[1])}"
    return None


def keeper(names, folder_of, window=STAIR_WINDOW):
    """keep(a, b): whether the rule above lets frames a and b be matched. Each frame belongs to one
    floor (a stairs half to the floor it is on); frames meet if they are on the same floor, or within
    `window` frames of each other in one stairs folder (STAIR_WINDOW steps of frames)."""
    by = defaultdict(list)
    for n in names:
        by[folder_of[n]].append(n)
    floor_of, pos = {}, {}
    for f, members in by.items():
        k = parse(f)
        for i, n in enumerate(members):
            pos[n] = i
            floor_of[n] = k[1] if k[0] == "floor" or i < (len(members) + 1) // 2 else k[2]

    def keep(a, b):
        if folder_of[a] == folder_of[b] and folder_of[a].startswith("stairs") and abs(pos[a] - pos[b]) <= window:
            return True
        return floor_of[a] == floor_of[b]
    return keep
