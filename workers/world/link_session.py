"""Place a new recording in its world by matching what it saw against the recordings already there.

    python link_session.py <new_out> <ref_out> [<ref_out> ...] [--truth <full_out>]

Each recording has its own frame (origin = where its car started). To put recording B into the
world of A we need the rotation and shift that make B's walls land on A's walls:

  1. Coarse: floor plans (plan.bin) of both. Try every heading (1.5 deg steps); for each, slide
     B over A with an FFT cross-correlation and score "B's walls on A's walls" minus
     "B's walls on A's open floor". Best heading + shift wins.
  2. Fine: 3D point-to-plane ICP of B's map against A's map, started from the coarse answer.
  3. Check: share of B's walls (inside the part A has seen) that land on A's walls, and how many.
     Too little shared area -> not placed (the instructor can place it by hand).

Output: 4x4 row-major T (B frame -> world), placement 'matched' or 'unaligned', and the numbers.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys

import numpy as np
from scipy import ndimage, signal
from scipy.spatial import cKDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from map_session import icp, normals, voxel  # noqa: E402

COARSE = 0.16          # m, search grid
ROT_STEP = 1.5         # degrees
MIN_SHARED_M = 8.0     # metres of shared wall needed to trust a match
MIN_AGREE = 0.50       # share of B's walls (inside A's seen area) that must land on A's walls


def load_floor_z(out):
    mp = os.path.join(out, "map.json")
    if not os.path.isfile(mp):
        return None
    try:
        with open(mp, encoding="utf-8") as fh:
            z = json.load(fh).get("floor_z")
        return float(z) if z is not None else None
    except Exception:
        return None


def load_plan(out):
    with open(os.path.join(out, "plan.json"), encoding="utf-8") as fh:
        info = json.load(fh)
    with open(os.path.join(out, "plan.bin"), "rb") as fh:
        b = fh.read()
    W, H, c = info["W"], info["H"], info["cell"]
    st = np.frombuffer(b, np.uint8, W * H).reshape(H, W)
    jj, ii = np.nonzero(st == 2)
    walls = np.c_[info["x0"] + (ii + 0.5) * c, info["y0"] + (jj + 0.5) * c]
    jj, ii = np.nonzero(st == 1)
    free = np.c_[info["x0"] + (ii + 0.5) * c, info["y0"] + (jj + 0.5) * c]
    return walls, free


def load_map(out, vox=0.15):
    with open(os.path.join(out, "map.bin"), "rb") as fh:
        b = fh.read()
    n = len(b) // 8
    p = np.stack([np.frombuffer(b, "<i2", n, k * 2 * n) / 100 for k in range(3)], 1)
    return voxel(p, vox)


def T4(T):
    return np.array(T, float).reshape(4, 4)


def apply2(T, p):
    return p @ T[:2, :2].T + T[:2, 3]


def raster(p, x0, y0, W, H, c):
    g = np.zeros((H, W), np.float32)
    i = ((p[:, 0] - x0) / c).astype(int)
    j = ((p[:, 1] - y0) / c).astype(int)
    ok = (i >= 0) & (i < W) & (j >= 0) & (j < H)
    np.add.at(g, (j[ok], i[ok]), 1)
    return np.minimum(g, 1)


def link(new_out: str, refs: list, progress=None) -> dict:
    """refs: [(out_dir, T 16 floats row-major), ...] already placed in the world."""
    say = progress or (lambda f, s: None)
    # reference world: union of placed recordings
    rw, rf, rmaps = [], [], []
    for out, T in refs:
        T = T4(T)
        w, f = load_plan(out)
        rw.append(apply2(T, w)); rf.append(apply2(T, f))
        m = load_map(out)
        rmaps.append(m @ T[:3, :3].T + T[:3, 3])
    rw, rf, rmap = np.vstack(rw), np.vstack(rf), np.vstack(rmaps)
    nw, nf = load_plan(new_out)
    nw = voxel(nw, COARSE)                       # one point per coarse cell

    # reference grids (walls blurred a little for tolerance; free space for conflicts)
    allp = np.vstack([rw, rf])
    x0, y0 = allp.min(0) - 2
    W = int((allp[:, 0].max() + 2 - x0) / COARSE) + 1
    H = int((allp[:, 1].max() + 2 - y0) / COARSE) + 1
    Rw = raster(rw, x0, y0, W, H, COARSE)
    Rw = np.maximum(Rw, ndimage.gaussian_filter(Rw, 0.8) * 2.5).clip(0, 1)
    Rf = raster(rf, x0, y0, W, H, COARSE) * (1 - raster(rw, x0, y0, W, H, COARSE))
    Rf = ndimage.binary_erosion(Rf > 0, iterations=1).astype(np.float32)  # only clearly open floor

    best = []
    angles = np.arange(0, 360, ROT_STEP)
    for k, a in enumerate(angles):
        th = math.radians(a)
        R = np.array([[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]])
        q = nw @ R.T
        qx0, qy0 = q.min(0)
        w = int((q[:, 0].max() - qx0) / COARSE) + 1
        h = int((q[:, 1].max() - qy0) / COARSE) + 1
        N = raster(q, qx0, qy0, w, h, COARSE)
        Nf = N[::-1, ::-1]
        Cw = signal.fftconvolve(Rw, Nf, mode="full")
        Cf = signal.fftconvolve(Rf, Nf, mode="full")
        S = Cw - 1.0 * Cf
        m = np.unravel_index(np.argmax(S), S.shape)
        # shift: new cell u lands on ref cell u + kk, kk = m - (n - 1)
        kj, ki = m[0] - (h - 1), m[1] - (w - 1)
        tx, ty = x0 + ki * COARSE - qx0, y0 + kj * COARSE - qy0
        best.append((float(S[m]), a, tx, ty))
        if k % 24 == 0:
            say(k / len(angles) * 0.6, "linking")
    best.sort(reverse=True)
    score, a, tx, ty = best[0]
    # ambiguity: best score with a clearly different heading
    other = next((b for b in best[1:] if min(abs(b[1] - a), 360 - abs(b[1] - a)) > 10), (0, 0, 0, 0))

    # Pick distinct top hypotheses so symmetric corridors still have a chance after 3D ICP
    candidates = []
    for cand in best:
        ca, ctx, cty = cand[1], cand[2], cand[3]
        if any(min(abs(ca - pa), 360 - abs(ca - pa)) <= 10 and math.hypot(ctx - ptx, cty - pty) <= 2.0
               for _, pa, ptx, pty in candidates):
            continue
        candidates.append(cand)
        if len(candidates) >= 3:
            break

    # Initialize Z offset from floor elevation difference when available
    new_fz = load_floor_z(new_out)
    ref_fzs = []
    for out, T_ref in refs:
        rfz = load_floor_z(out)
        if rfz is not None:
            ref_fzs.append(rfz + float(T4(T_ref)[2, 3]))
    tz0 = float(np.median(ref_fzs) - new_fz) if (new_fz is not None and ref_fzs) else 0.0
    say(0.65, "linking")

    # fine: unconstrained 3D ICP of the new map against the reference maps
    src = load_map(new_out, 0.15)
    tree0 = cKDTree(rmap)
    nrm, planar = normals(tree0, rmap)
    mp, mn = rmap[planar], nrm[planar]
    tree = cKDTree(mp)
    nw_all, _ = load_plan(new_out)
    known = cKDTree(np.vstack([rw, rf]))
    rw_tree = cKDTree(rw)

    with open(os.path.join(new_out, "plan.json"), encoding="utf-8") as fh:
        cell = float(json.load(fh).get("cell", 0.08))
    best_eval = None
    for idx_c, (c_score, c_a, c_tx, c_ty) in enumerate(candidates):
        th = math.radians(c_a)
        T = np.eye(4)
        T[:2, :2] = [[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]]
        T[:3, 3] = [c_tx, c_ty, tz0]
        T, used, rms = icp(src, tree, mp, mn, T, iters=30, prior_w=0.0, maxds=(0.6, 0.3, 0.15))
        T, used, rms = icp(src, tree, mp, mn, T, iters=20, prior_w=0.0, maxds=(0.25, 0.15, 0.12))

        q = apply2(T, nw_all)
        inside = known.query(q, distance_upper_bound=0.2)[0] < np.inf
        on_wall = rw_tree.query(q[inside], distance_upper_bound=0.2)[0] < np.inf if inside.any() else np.zeros(0, bool)
        agree = float(on_wall.mean()) if len(on_wall) else 0.0
        shared_m = float(on_wall.sum()) * cell
        ok = agree >= MIN_AGREE and shared_m >= MIN_SHARED_M
        rank = (1 if ok else 0, round(agree * shared_m, 2), -(rms if math.isfinite(rms) else 999.0))
        if best_eval is None or rank > best_eval[0]:
            best_eval = (rank, T, used, rms, agree, shared_m, ok, c_score, c_a, c_tx, c_ty)
        say(0.70 + 0.25 * (idx_c + 1) / len(candidates), "linking")

    _, T, used, rms, agree, shared_m, ok, score, a, tx, ty = best_eval
    say(0.95, "linking")
    return {
        "T": [round(float(v), 6) for v in T.ravel()],
        "placement": "matched" if ok else "unaligned",
        "agree": round(agree, 3), "shared_wall_m": round(shared_m, 1),
        "heading_deg": round(math.degrees(math.atan2(T[1, 0], T[0, 0])), 2),
        "shift_m": [round(float(T[0, 3]), 3), round(float(T[1, 3]), 3), round(float(T[2, 3]), 3)],
        "coarse": {"heading_deg": a, "shift_m": [round(tx, 2), round(ty, 2)], "score": round(score, 1),
                   "runner_up": {"heading_deg": other[1], "score": round(other[0], 1)}},
        "icp_rms_cm": round(rms * 100, 2) if math.isfinite(rms) else None, "icp_points": used,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("new_out")
    ap.add_argument("refs", nargs="+")
    ap.add_argument("--truth", help="out folder of a full map that contains both (for testing)")
    a = ap.parse_args()
    ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    res = link(a.new_out, [(r, ident) for r in a.refs], progress=lambda f, s: print(f"  {s} {f * 100:.0f}%", flush=True))
    if a.truth:
        with open(os.path.join(a.truth, "path.json"), encoding="utf-8") as fh:
            full = json.load(fh)
        with open(os.path.join(a.new_out, "path.json"), encoding="utf-8") as fh:
            newp = json.load(fh)
        i = int(np.argmin(np.abs(np.array(full["t"]) - newp["t"][0])))
        res["truth"] = {"heading_deg": round(math.degrees(full["yaw"][i]), 2), "shift_m": [full["x"][i], full["y"][i], full["z"][i]]}
        e = np.array(res["shift_m"][:2]) - np.array(res["truth"]["shift_m"][:2])
        dh = (res["heading_deg"] - res["truth"]["heading_deg"] + 180) % 360 - 180
        res["error"] = {"position_cm": round(float(np.hypot(*e)) * 100, 1), "heading_deg": round(dh, 2)}
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
