import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile
from unittest import mock

sys.path.insert(0, os.path.abspath("workers/world"))
import link_session as ls  # noqa: E402
import map_session as ms  # noqa: E402
import merge_world as mw  # noqa: E402
import world_worker as ww  # noqa: E402


class WorldWorkerTests(unittest.TestCase):
    def test_site_builds_rest_route_url(self):
        s = ww.Site("http://localhost:8881/", "tok")
        self.assertEqual(s.base, "http://localhost:8881")
        self.assertEqual(s.token, "tok")

    def test_extract_session_prevents_traversal_and_requires_bag(self):
        tmp = tempfile.mkdtemp(prefix="ww-test-")
        try:
            zpath = os.path.join(tmp, "drive.zip")
            with zipfile.ZipFile(zpath, "w") as z:
                z.writestr("session1/bag/bag_0.db3", b"ROS2BAG")
                z.writestr("session1/../evil.txt", b"BAD")
                z.writestr("session1/notes.txt", b"ok")

            dest = os.path.join(tmp, "out")
            os.makedirs(dest, exist_ok=True)
            ww.extract_session(zpath, "session1", dest)
            self.assertTrue(os.path.isfile(os.path.join(dest, "bag", "bag_0.db3")))
            self.assertTrue(os.path.isfile(os.path.join(dest, "notes.txt")))
            self.assertFalse(os.path.exists(os.path.join(tmp, "evil.txt")))

            bad_zip = os.path.join(tmp, "nobag.zip")
            with zipfile.ZipFile(bad_zip, "w") as z:
                z.writestr("notes.txt", b"only notes")
            dest2 = os.path.join(tmp, "out2")
            os.makedirs(dest2, exist_ok=True)
            with self.assertRaises(RuntimeError):
                ww.extract_session(bad_zip, "", dest2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_read_token_file_finds_script_adjacent_token(self):
        tok_path = os.path.join(os.path.abspath("workers/world"), "worker-token.txt")
        existed = os.path.exists(tok_path)
        tmp = tempfile.mkdtemp(prefix="ww-env-")
        try:
            if not existed:
                with open(tok_path, "w", encoding="utf-8") as fh:
                    fh.write("ufw_testtoken123\n")
                with mock.patch.dict(os.environ, {"LOCALAPPDATA": tmp}):
                    self.assertEqual(ww.read_token_file(), "ufw_testtoken123")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            if not existed and os.path.exists(tok_path):
                os.unlink(tok_path)

    def test_map_session_se3_and_voxel_helpers(self):
        import numpy as np
        v = np.array([0.2, -0.3, 0.4])
        S = ms.skew(v)
        self.assertTrue(np.allclose(S, -S.T))
        R = ms.so3_exp(v)
        self.assertTrue(np.allclose(R @ R.T, np.eye(3), atol=1e-6))
        v_back = ms.so3_log(R)
        self.assertTrue(np.allclose(v, v_back, atol=1e-6))
        q = ms.quat(R)
        self.assertAlmostEqual(sum(c * c for c in q), 1.0, places=6)

        pts = np.array([[0.01, 0.01, 0.01], [0.02, 0.02, 0.02], [1.0, 1.0, 1.0]])
        reduced = ms.voxel(pts, 0.1)
        self.assertEqual(len(reduced), 2)

    def test_handle_requires_existing_zip_path(self):
        fake_site = mock.Mock()
        with self.assertRaises(RuntimeError):
            ww.handle(fake_site, {"drive_id": 1, "job_id": "j1", "name": "demo", "zip_path": "/no/such/file.zip", "out_dir": "/tmp/out"})

    def test_link_and_merge_world_fuse_overlapping_recordings(self):
        import math
        import numpy as np

        tmp = tempfile.mkdtemp(prefix="ww-merge-")
        try:
            d1 = os.path.join(tmp, "drive1", "out")
            d2 = os.path.join(tmp, "drive2", "out")
            w_out = os.path.join(tmp, "world", "out")
            os.makedirs(d1)
            os.makedirs(d2)

            # Build an L-shaped corridor (walls around x in [0, 14] x [0, 3] and x in [11, 14] x [3, 12])
            def make_L_drive(out_dir, T_w_from_d, color_rgb, z_floor_w=-0.3):
                xs, ys, zs = [], [], []
                for x in np.arange(0.0, 14.0, 0.06):
                    for z in np.arange(z_floor_w, z_floor_w + 1.5, 0.08):
                        xs.extend([x, x])
                        ys.extend([0.0, 3.0 if x < 11.0 else 12.0])
                        zs.extend([z, z])
                for y in np.arange(0.0, 12.0, 0.06):
                    for z in np.arange(z_floor_w, z_floor_w + 1.5, 0.08):
                        xs.append(14.0 if y >= 0 else 0.0)
                        ys.append(y)
                        zs.append(z)
                        if y >= 3.0:
                            xs.append(11.0)
                            ys.append(y)
                            zs.append(z)
                for y in np.arange(0.0, 3.0, 0.06):
                    for z in np.arange(z_floor_w, z_floor_w + 1.5, 0.08):
                        xs.append(0.0)
                        ys.append(y)
                        zs.append(z)
                # Floor points across corridor
                fx, fy = np.meshgrid(np.arange(0.2, 13.8, 0.12), np.arange(0.2, 2.8, 0.12))
                xs.extend(fx.ravel().tolist()); ys.extend(fy.ravel().tolist()); zs.extend([z_floor_w] * fx.size)
                fx2, fy2 = np.meshgrid(np.arange(11.2, 13.8, 0.12), np.arange(2.8, 11.8, 0.12))
                xs.extend(fx2.ravel().tolist()); ys.extend(fy2.ravel().tolist()); zs.extend([z_floor_w] * fx2.size)

                P_w = np.c_[xs, ys, zs]
                Tinv = np.linalg.inv(T_w_from_d)
                P_d = P_w @ Tinv[:3, :3].T + Tinv[:3, 3]
                P_d = ms.voxel(P_d, 0.06)
                z_local = float(z_floor_w - T_w_from_d[2, 3])
                n = len(P_d)
                c = np.clip(np.round(P_d * 100), -32768, 32767).astype("<i2")
                with open(os.path.join(out_dir, "map.bin"), "wb") as fh:
                    fh.write(c[:, 0].tobytes()); fh.write(c[:, 1].tobytes()); fh.write(c[:, 2].tobytes())
                    fh.write(np.full(n, 100, np.uint8).tobytes())
                    fh.write(np.full(n, 3, np.uint8).tobytes())
                with open(os.path.join(out_dir, "map_rgb.bin"), "wb") as fh:
                    fh.write(np.full(n, color_rgb[0], np.uint8).tobytes())
                    fh.write(np.full(n, color_rgb[1], np.uint8).tobytes())
                    fh.write(np.full(n, color_rgb[2], np.uint8).tobytes())
                    fh.write(np.full(n, 2, np.uint8).tobytes())

                # plan.bin on 0.08 m grid in local frame
                x0 = float(P_d[:, 0].min()) - 0.5
                y0 = float(P_d[:, 1].min()) - 0.5
                W = int((float(P_d[:, 0].max()) + 0.5 - x0) / 0.08) + 1
                H = int((float(P_d[:, 1].max()) + 0.5 - y0) / 0.08) + 1
                st = np.zeros((H, W), np.uint8)
                flo_mask = np.abs(P_d[:, 2] - z_local) < 0.15
                wal_mask = P_d[:, 2] > z_local + 0.25
                for pts, code in ((P_d[flo_mask], 1), (P_d[wal_mask], 2)):
                    ci = np.clip(((pts[:, 0] - x0) / 0.08).astype(int), 0, W - 1)
                    cj = np.clip(((pts[:, 1] - y0) / 0.08).astype(int), 0, H - 1)
                    st[cj, ci] = code
                with open(os.path.join(out_dir, "plan.bin"), "wb") as fh:
                    fh.write(st.tobytes())
                    fh.write(np.full((H, W), round(z_local * 100), "<i2").tobytes())
                with open(os.path.join(out_dir, "plan.json"), "w", encoding="utf-8") as fh:
                    json.dump({"cell": 0.08, "x0": round(x0, 3), "y0": round(y0, 3), "W": W, "H": H, "lidar_height_m": 0.31}, fh)

                t_arr = np.linspace(0, 10, 25)
                px_w = np.linspace(1.0, 12.5, 25)
                py_w = np.full(25, 1.5)
                pz_w = np.full(25, z_floor_w + 0.31)
                p_d = np.c_[px_w, py_w, pz_w] @ Tinv[:3, :3].T + Tinv[:3, 3]
                with open(os.path.join(out_dir, "path.json"), "w", encoding="utf-8") as fh:
                    json.dump({"t": t_arr.tolist(), "x": p_d[:, 0].tolist(), "y": p_d[:, 1].tolist(),
                               "z": p_d[:, 2].tolist(), "yaw": [0.0] * 25}, fh)
                with open(os.path.join(out_dir, "map.json"), "w", encoding="utf-8") as fh:
                    json.dump({"floor_z": z_local, "lidar_height_m": 0.31, "path_length_m": 11.5,
                               "duration_s": 10.0, "scans": 25, "t0_epoch": 1000.0}, fh)

                # Light scan bundles for TSDF fusion
                sc_pts = np.clip(np.round(P_d * 100), -32768, 32767).astype("<i2")
                sc_bin = sc_pts[:, 0].tobytes() + sc_pts[:, 1].tobytes() + sc_pts[:, 2].tobytes()
                with open(os.path.join(out_dir, "scans-000.bin"), "wb") as fh:
                    fh.write(sc_bin)
                with open(os.path.join(out_dir, "scans.json"), "w", encoding="utf-8") as fh:
                    json.dump({"chunks": ["scans-000.bin"], "t": [5.0], "c": [0], "o": [0], "n": [len(sc_pts)]}, fh)
                return n

            T_true = np.eye(4)
            th = math.radians(90.0)
            T_true[:2, :2] = [[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]]
            T_true[:3, 3] = [18.0, -4.0, 0.25]

            n1 = make_L_drive(d1, np.eye(4), (200, 100, 50))
            n2 = make_L_drive(d2, T_true, (100, 200, 150))

            rel = ls.link(d2, [(d1, np.eye(4).ravel().tolist())])
            self.assertEqual(rel["placement"], "matched")
            self.assertLess(rel["icp_rms_cm"], 4.0)
            self.assertAlmostEqual(rel["shift_m"][0], 18.0, delta=0.15)
            self.assertAlmostEqual(rel["shift_m"][1], -4.0, delta=0.15)
            self.assertAlmostEqual(rel["shift_m"][2], 0.25, delta=0.1)

            merged = mw.merge_world(w_out, [(d1, np.eye(4).ravel().tolist()), (d2, rel["T"])])
            self.assertGreater(merged["map_points"], 0)
            # Fused 6cm voxel cloud deduplicates overlap instead of stacking both drives' points.
            self.assertLess(merged["map_points"], n1 + n2 - 1000)
            for fname in ("map.bin", "map_rgb.bin", "map.json", "plan.bin", "plan.json", "cover.png", "path.json", "mesh.bin", "mesh.json"):
                self.assertTrue(os.path.isfile(os.path.join(w_out, fname)), f"missing {fname}")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
