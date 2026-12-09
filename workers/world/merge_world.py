"""
Fuse all placed recordings of a 3D world into one unified map, floor plan, cover, and TSDF mesh.

Run via world_worker.py (automatically when a recording joins a world, or on a merge job),
or from the CLI:
    python merge_world.py <world_out_dir> <drive1_out> <T1_16_csv> <drive2_out> <T2_16_csv> ...
"""

import argparse
import json
import math
import os
import sys
import time

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from scipy.spatial import cKDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import link_session as ls  # noqa: E402
import map_session as ms  # noqa: E402
import mesh_session as msh  # noqa: E402
import plan_session as ps  # noqa: E402


CELL = ps.CELL          # 0.08 m floor-plan cell
MAP_VOXEL = ms.MAP_VOXEL  # 0.06 m point-cloud voxel


def _T4(T) -> np.ndarray:
    if T is None:
        return np.eye(4, dtype=np.float64)
    if isinstance(T, str):
        T = [float(x) for x in T.split(",")]
    return np.asarray(T, dtype=np.float64).reshape(4, 4)


def _rot_to_quat(R: np.ndarray):
    return ms.quat(R)


def _load_map_bin(out_dir: str):
    mb = os.path.join(out_dir, "map.bin")
    with open(mb, "rb") as fh:
        b = fh.read()
    n = len(b) // 8
    xyz = np.stack([np.frombuffer(b, "<i2", n, k * 2 * n) / 100.0 for k in range(3)], 1).astype(np.float64)
    refl = np.frombuffer(b, np.uint8, n, 6 * n).astype(np.float64)
    hits = np.maximum(np.frombuffer(b, np.uint8, n, 7 * n).astype(np.float64), 1.0)
    rb = os.path.join(out_dir, "map_rgb.bin")
    rgb = None
    seen = None
    if os.path.isfile(rb) and os.path.getsize(rb) == 4 * n:
        with open(rb, "rb") as fh:
            c = np.frombuffer(fh.read(), np.uint8)
        rgb = np.stack([c[:n], c[n:2 * n], c[2 * n:3 * n]], 1).astype(np.float64)
        seen = c[3 * n:].astype(np.float64)
    return xyz, refl, hits, rgb, seen


def merge_point_clouds(out_dir: str, drives: list):
    """Merge placed drives' point clouds & camera colours into one 6 cm voxel map."""
    all_xyz, all_refl, all_hits = [], [], []
    all_rgb, all_seen = [], []
    any_rgb = False

    for d_out, T_raw in drives:
        T = _T4(T_raw)
        xyz, refl, hits, rgb, seen = _load_map_bin(d_out)
        if not len(xyz):
            continue
        xyz_w = xyz @ T[:3, :3].T + T[:3, 3]
        all_xyz.append(xyz_w)
        all_refl.append(refl)
        all_hits.append(hits)
        if rgb is not None and seen is not None:
            any_rgb = True
            all_rgb.append(rgb)
            all_seen.append(seen)
        else:
            all_rgb.append(np.zeros((len(xyz), 3), np.float64))
            all_seen.append(np.zeros(len(xyz), np.float64))

    if not all_xyz:
        raise RuntimeError("No map points found in placed recordings.")

    P = np.vstack(all_xyz)
    REFL = np.concatenate(all_refl)
    HITS = np.concatenate(all_hits)
    RGB = np.vstack(all_rgb) if any_rgb else None
    SEEN = np.concatenate(all_seen) if any_rgb else None

    g = np.floor(P / MAP_VOXEL).astype(np.int64)
    g0 = g.min(0)
    rel = g - g0
    span = rel.max(0) + 1
    key = (rel[:, 0] * span[1] + rel[:, 1]) * span[2] + rel[:, 2]
    _, inv = np.unique(key, return_inverse=True)
    nvox = int(inv.max()) + 1

    wsum = np.bincount(inv, HITS, nvox)
    w_safe = np.maximum(wsum, 1.0)
    cen = np.stack([np.bincount(inv, P[:, k] * HITS, nvox) / w_safe for k in range(3)], 1)
    refl_out = np.bincount(inv, REFL * HITS, nvox) / w_safe
    hits_out = np.minimum(wsum, 255.0)

    c = np.clip(np.round(cen * 100.0), -32768, 32767).astype("<i2")
    with open(os.path.join(out_dir, "map.bin"), "wb") as fh:
        fh.write(c[:, 0].tobytes())
        fh.write(c[:, 1].tobytes())
        fh.write(c[:, 2].tobytes())
        fh.write(np.clip(np.round(refl_out), 0, 255).astype(np.uint8).tobytes())
        fh.write(np.clip(np.round(hits_out), 0, 255).astype(np.uint8).tobytes())

    colour_meta = None
    if any_rgb and RGB is not None and SEEN is not None:
        ssum = np.bincount(inv, SEEN, nvox)
        has_c = ssum > 0
        rgb_out = np.zeros((nvox, 3), np.uint8)
        s_safe = np.maximum(ssum, 1.0)
        for ch in range(3):
            v = np.bincount(inv, RGB[:, ch] * SEEN, nvox) / s_safe
            rgb_out[:, ch] = np.where(has_c, np.clip(np.round(v), 0, 255), 0).astype(np.uint8)
        seen_out = np.clip(np.round(ssum), 0, 255).astype(np.uint8)
        with open(os.path.join(out_dir, "map_rgb.bin"), "wb") as fh:
            fh.write(rgb_out[:, 0].tobytes())
            fh.write(rgb_out[:, 1].tobytes())
            fh.write(rgb_out[:, 2].tobytes())
            fh.write(seen_out.tobytes())
        n_col = int(has_c.sum())
        colour_meta = {"coloured_points": n_col, "share": round(n_col / max(1, nvox), 3)}

    return cen.astype(np.float32), hits_out, colour_meta


def merge_paths(out_dir: str, drives: list):
    """Transform each drive's path.json into world coordinates and write merged path.json."""
    combined = {"t": [], "x": [], "y": [], "z": [], "yaw": [], "qw": [], "qx": [], "qy": [], "qz": []}
    drive_polylines = []
    drive_xyzs = []
    floor_zs = []
    lidar_hs = []
    total_scans = 0
    total_len = 0.0
    total_dur = 0.0
    t_offset = 0.0
    metas = []

    for d_out, T_raw in drives:
        T = _T4(T_raw)
        R = T[:3, :3]
        with open(os.path.join(d_out, "path.json"), encoding="utf-8") as fh:
            p = json.load(fh)
        mp = os.path.join(d_out, "map.json")
        if os.path.isfile(mp):
            with open(mp, encoding="utf-8") as fh:
                m = json.load(fh)
        else:
            m = {}
        metas.append(m)
        if m.get("floor_z") is not None:
            floor_zs.append(float(m["floor_z"]) + float(T[2, 3]))
        if m.get("lidar_height_m") is not None:
            lidar_hs.append(float(m["lidar_height_m"]))
        total_scans += int(m.get("scans", 0))
        total_len += float(m.get("path_length_m", 0.0))
        total_dur += float(m.get("duration_s", 0.0))

        px = np.asarray(p["x"], np.float64)
        py = np.asarray(p["y"], np.float64)
        pz = np.asarray(p["z"], np.float64)
        xyz = np.c_[px, py, pz] @ R.T + T[:3, 3]
        drive_polylines.append((xyz[:, 0].copy(), xyz[:, 1].copy()))
        drive_xyzs.append(xyz)

        pt = np.asarray(p["t"], np.float64)
        has_q = all(k in p for k in ("qw", "qx", "qy", "qz"))
        for k in range(len(xyz)):
            if has_q:
                Rq = msh.quat_to_R(p["qw"][k], p["qx"][k], p["qy"][k], p["qz"][k])
                Rw = R @ Rq
            else:
                cy, sy = math.cos(p["yaw"][k]), math.sin(p["yaw"][k])
                Rw = R @ np.array([[cy, -sy, 0.0], [sy, cy, 0.0], [0.0, 0.0, 1.0]])
            qw, qx, qy, qz = _rot_to_quat(Rw)
            yaw = math.atan2(Rw[1, 0], Rw[0, 0])
            for key, val in zip(("t", "x", "y", "z", "yaw", "qw", "qx", "qy", "qz"),
                                (t_offset + pt[k], xyz[k, 0], xyz[k, 1], xyz[k, 2], yaw, qw, qx, qy, qz)):
                combined[key].append(round(float(val), 4))
        if len(pt):
            t_offset += float(pt[-1])

    with open(os.path.join(out_dir, "path.json"), "w", encoding="utf-8") as fh:
        json.dump(combined, fh, separators=(",", ":"))
    all_xyz = np.vstack(drive_xyzs) if drive_xyzs else np.zeros((0, 3))
    floor_z = float(np.median(floor_zs)) if floor_zs else -0.3
    h0 = float(np.median(lidar_hs)) if lidar_hs else 0.31
    return {
        "combined": combined,
        "polylines": drive_polylines,
        "xyz": all_xyz,
        "floor_z": floor_z,
        "lidar_height_m": h0,
        "scans": total_scans,
        "path_length_m": round(total_len, 2),
        "duration_s": round(total_dur, 2),
        "t0_epoch": float(metas[0].get("t0_epoch", 0.0)) if metas else 0.0,
    }


def write_cover_multi(out_dir: str, state: np.ndarray, x0: float, y0: float, polylines: list,
                      W_OUT: int = 960, H_OUT: int = 600):
    """Card picture for merged world: full combined floor plan with each recording path drawn cleanly."""
    jj, ii = np.nonzero(state > 0)
    if not len(jj):
        return
    j0, j1, i0, i1 = int(jj.min()), int(jj.max()) + 1, int(ii.min()), int(ii.max()) + 1
    st = state[j0:j1, i0:i1]
    walls = ndimage.binary_dilation(st == 2, iterations=1)
    a = np.full(st.shape + (3,), (245, 247, 249), np.uint8)
    a[st == 1] = (255, 255, 255)
    a[walls] = (15, 23, 32)
    img = Image.fromarray(a[::-1])
    sc = min((W_OUT - 60) / img.width, (H_OUT - 60) / img.height)
    img = img.resize((max(1, int(img.width * sc)), max(1, int(img.height * sc))), Image.LANCZOS)
    canvas = Image.new("RGB", (W_OUT, H_OUT), (245, 247, 249))
    ox, oy = (W_OUT - img.width) // 2, (H_OUT - img.height) // 2
    canvas.paste(img, (ox, oy))
    d = ImageDraw.Draw(canvas)
    hh = j1 - j0
    palette = [(18, 179, 156), (14, 145, 194), (99, 102, 241), (217, 119, 6)]
    for idx, (px, py) in enumerate(polylines):
        if not len(px):
            continue
        pts = [(ox + ((float(x) - x0) / CELL - i0) * sc, oy + (hh - ((float(y) - y0) / CELL - j0)) * sc)
               for x, y in zip(px[::5], py[::5])]
        if len(pts) > 1:
            d.line(pts, fill=palette[idx % len(palette)], width=4, joint="curve")
    canvas.save(os.path.join(out_dir, "cover.png"), optimize=True)


def _write_previews(out_dir: str, cen: np.ndarray, polylines: list, floor_z: float):
    def preview(pts, ax_u, ax_v, name, flip_v=True, px=0.05):
        if not len(pts):
            return
        u, v = pts[:, ax_u], pts[:, ax_v]
        u0, v0 = float(u.min()), float(v.min())
        W = int((float(u.max()) - u0) / px) + 21
        H = int((float(v.max()) - v0) / px) + 21
        sc = min(1.0, 2400 / max(W, H))
        W, H = max(2, int(W * sc)), max(2, int(H * sc))
        img = Image.new("RGB", (W, H), (250, 251, 252))
        px2 = px / sc
        uu = ((u - u0) / px2 + 10).astype(int)
        vv = ((v - v0) / px2 + 10).astype(int)
        if flip_v:
            vv = H - 1 - vv
        a_ = np.asarray(img).copy()
        ok = (uu >= 0) & (uu < W) & (vv >= 0) & (vv < H)
        a_[vv[ok], uu[ok]] = (90, 100, 112)
        img = Image.fromarray(a_)
        if ax_u == 0 and ax_v == 1:
            dr = ImageDraw.Draw(img)
            for p_x, p_y in polylines:
                pu = ((p_x - u0) / px2 + 10)
                pv = H - 1 - ((p_y - v0) / px2 + 10)
                if len(pu) > 1:
                    dr.line(list(zip(pu.tolist(), pv.tolist())), fill=(11, 138, 122), width=3)
                if len(pu):
                    dr.ellipse([pu[0] - 5, pv[0] - 5, pu[0] + 5, pv[0] + 5], fill=(11, 138, 122))
                    dr.ellipse([pu[-1] - 5, pv[-1] - 5, pu[-1] + 5, pv[-1] + 5], fill=(217, 72, 15))
        img.save(os.path.join(out_dir, name))

    sel_mid = (cen[:, 2] > floor_z + 0.15) & (cen[:, 2] < floor_z + 1.6)
    preview(cen[sel_mid], 0, 1, "preview_top.png")
    preview(cen, 0, 2, "preview_side.png")


def merge_plan(out_dir: str, cen: np.ndarray, hits: np.ndarray, drives: list, path_info: dict):
    """Build one un-aliased 0.08 m floor plan from all drives' free floor + the fused wall points."""
    floor_z = path_info["floor_z"]
    h0 = path_info["lidar_height_m"]
    polylines = path_info["polylines"]

    x0 = float(cen[:, 0].min()) - 0.5
    y0 = float(cen[:, 1].min()) - 0.5
    W = int((float(cen[:, 0].max()) + 0.5 - x0) / CELL) + 1
    H = int((float(cen[:, 1].max()) + 0.5 - y0) / CELL) + 1

    # Free floor cells from each drive's transformed ray-traced plan.bin (sub-sampled so rotation adds no pinholes)
    flo = np.zeros((H, W), bool)
    offs = ((-0.025, -0.025), (0.025, -0.025), (-0.025, 0.025), (0.025, 0.025))
    for d_out, T_raw in drives:
        pj = os.path.join(d_out, "plan.json")
        pb = os.path.join(d_out, "plan.bin")
        if not (os.path.isfile(pj) and os.path.isfile(pb)):
            continue
        T = _T4(T_raw)
        with open(pj, encoding="utf-8") as fh:
            info = json.load(fh)
        dw, dh, dc = info["W"], info["H"], info["cell"]
        with open(pb, "rb") as fh:
            st = np.frombuffer(fh.read(), np.uint8, dw * dh).reshape(dh, dw)
        jj, ii = np.nonzero(st > 0)
        if not len(jj):
            continue
        pts_d = np.c_[info["x0"] + (ii + 0.5) * dc, info["y0"] + (jj + 0.5) * dc]
        pts_w = ls.apply2(T, pts_d)
        for ox, oy in offs:
            ci = ((pts_w[:, 0] + ox - x0) / CELL).astype(int)
            cj = ((pts_w[:, 1] + oy - y0) / CELL).astype(int)
            ok = (ci >= 0) & (ci < W) & (cj >= 0) & (cj < H)
            flo[cj[ok], ci[ok]] = True

    # Ensure driven lanes are always walkable floor
    for px, py in polylines:
        ci = ((px - x0) / CELL).astype(int)
        cj = ((py - y0) / CELL).astype(int)
        ok = (ci >= 0) & (ci < W) & (cj >= 0) & (cj < H)
        flo[cj[ok], ci[ok]] = True
    flo = ndimage.binary_closing(flo, np.ones((3, 3)))

    # Walls extracted directly in fused world coordinates (sharp at any rotation!)
    wz = (cen[:, 2] > floor_z + 0.15) & (cen[:, 2] < floor_z + 1.25)
    wall_pts = cen[wz]
    wall_hits = hits[wz]
    w_grid = np.zeros((H, W), np.float32)
    ci = ((wall_pts[:, 0] - x0) / CELL).astype(int)
    cj = ((wall_pts[:, 1] - y0) / CELL).astype(int)
    ok = (ci >= 0) & (ci < W) & (cj >= 0) & (cj < H)
    np.add.at(w_grid, (cj[ok], ci[ok]), wall_hits[ok])
    occ = w_grid >= 2.0

    state = np.zeros((H, W), np.uint8)
    state[flo] = 1
    state[occ] = 2

    floor_cm = np.full((H, W), int(max(-32768, min(32767, round(floor_z * 100)))), "<i2")
    with open(os.path.join(out_dir, "plan.bin"), "wb") as fh:
        fh.write(state.tobytes())
        fh.write(floor_cm.tobytes())

    info = {
        "format": "uint8 state[H*W] (0 unknown, 1 floor, 2 wall), int16 floor_cm[H*W]; row j = y0 + j*cell",
        "cell": CELL, "x0": round(x0, 3), "y0": round(y0, 3), "W": W, "H": H,
        "lidar_height_m": round(h0, 3), "wall_h_m": 1.1,
        "counts": {"floor": int((state == 1).sum()), "wall": int((state == 2).sum())},
    }
    with open(os.path.join(out_dir, "plan.json"), "w", encoding="utf-8") as fh:
        json.dump(info, fh, indent=1)

    try:
        a = np.full((H, W, 3), 250, np.uint8)
        a[state == 1] = (226, 231, 236)
        a[state == 2] = (40, 50, 60)
        for px, py in polylines:
            for i in range(0, len(px), 3):
                ci, cj = int((px[i] - x0) / CELL), int((py[i] - y0) / CELL)
                if 0 <= ci < W and 0 <= cj < H:
                    a[cj, ci] = (11, 138, 122)
        Image.fromarray(a[::-1]).save(os.path.join(out_dir, "preview_plan.png"))
        write_cover_multi(out_dir, state, x0, y0, polylines)
        _write_previews(out_dir, cen, polylines, floor_z)
    except Exception:
        pass
    return info


def merge_world(world_out_dir: str, drives: list, progress=None) -> dict:
    """
    Fuse all placed drives into one unified map, floor plan, cover, and TSDF mesh in `world_out_dir`.
    drives: [(drive_out_dir, T_16_or_4x4), ...]
    """
    say = progress or (lambda f, s: None)
    t_start = time.time()
    os.makedirs(world_out_dir, exist_ok=True)
    if len(drives) < 2:
        raise RuntimeError("Need at least 2 placed recordings to build a merged world.")

    say(0.05, "merging map")
    cen, hits, colour_meta = merge_point_clouds(world_out_dir, drives)
    path_info = merge_paths(world_out_dir, drives)

    map_summary = {
        "format_version": "0.1",
        "merged_drives": len(drives),
        "t0_epoch": path_info["t0_epoch"],
        "scans": path_info["scans"],
        "map_points": int(len(cen)),
        "map_voxel_m": MAP_VOXEL,
        "map_format": "planar little-endian: int16 x[n], y[n], z[n] (cm), uint8 reflectivity[n], uint8 hits[n]; n = size / 8",
        "extent_m": {"min": np.round(cen.min(0), 2).tolist(), "max": np.round(cen.max(0), 2).tolist()},
        "path_length_m": path_info["path_length_m"],
        "duration_s": path_info["duration_s"],
        "floor_z": round(path_info["floor_z"], 3),
        "ceiling_cut_m": 1.9,
        "lidar_height_m": round(path_info["lidar_height_m"], 3),
    }
    if colour_meta:
        map_summary["colour"] = colour_meta
    with open(os.path.join(world_out_dir, "map.json"), "w", encoding="utf-8") as fh:
        json.dump(map_summary, fh, indent=1)

    say(0.15, "merging plan")
    plan_info = merge_plan(world_out_dir, cen, hits, drives, path_info)

    say(0.22, "merging 3D model")
    all_pts, all_orig = [], []
    for d_out, T_raw in drives:
        if not os.path.isfile(os.path.join(d_out, "scans.json")):
            continue
        T = _T4(T_raw)
        R = T[:3, :3].astype(np.float32)
        t = T[:3, 3].astype(np.float32)
        pts, orig = msh.scans_from_bundles(d_out)
        for p, o in zip(pts, orig):
            all_pts.append((p @ R.T + t).astype(np.float32))
            all_orig.append((o @ R.T + t).astype(np.float32))

    mesh_meta = None
    if all_pts:
        try:
            mesh_meta = msh.fuse_scans(
                world_out_dir,
                all_pts,
                all_orig,
                carve_every=2,
                full=False,
                progress=lambda f, s: say(0.22 + 0.76 * f, f"merging {s}"),
            )
        except Exception as e:  # noqa: BLE001
            mesh_meta = {"error": str(e)[:200]}

    say(1.0, "merged")
    return {
        "map_points": map_summary["map_points"],
        "path_length_m": map_summary["path_length_m"],
        "duration_s": map_summary["duration_s"],
        "drives": len(drives),
        "plan": plan_info["counts"],
        "mesh": {k: mesh_meta[k] for k in ("nt", "nv", "voxel_m", "run_s")} if mesh_meta and "nt" in mesh_meta else mesh_meta,
        "run_s": round(time.time() - t_start, 1),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("world_out_dir")
    ap.add_argument("specs", nargs="+", help="Pairs of <drive_out_dir> <T_comma_16_or_identity>")
    a = ap.parse_args()
    if len(a.specs) % 2:
        ap.error("Pass pairs of <drive_out_dir> <T_comma_16_or_identity>.")
    drives = []
    ident = ",".join(["1,0,0,0", "0,1,0,0", "0,0,1,0", "0,0,0,1"])
    for i in range(0, len(a.specs), 2):
        t_raw = ident if a.specs[i + 1] in ("identity", "I", "origin") else a.specs[i + 1]
        drives.append((a.specs[i], t_raw))
    res = merge_world(a.world_out_dir, drives, progress=lambda f, s: print(f"  {s} {f * 100:.0f}%", flush=True))
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
