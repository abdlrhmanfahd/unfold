import io
import json
import os
import sys
import unittest
import zipfile
from unittest import mock

sys.path.insert(0, os.path.abspath("workers/extractor"))
import unfold_worker as uw  # noqa: E402


def make_sample_zip() -> tuple[bytes, list[dict]]:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("report.docx", b"not-used-directly")
        z.writestr("src/speed_ctrl.py", "def step(e):\n    return 0.5 * e\n")
        z.writestr("logs/speed.csv", "t,v_meas,v_ref\n0.0,0.1,0.6\n0.1,0.5,0.6\n")
        z.writestr("figures/plot1.png", b"PNGDATA")
    files = [
        {"path": "report.docx", "size": 100, "kind": "report", "blocked": False},
        {"path": "src/speed_ctrl.py", "size": 40, "kind": "code", "blocked": False},
        {"path": "logs/speed.csv", "size": 50, "kind": "data", "blocked": False},
        {"path": "figures/plot1.png", "size": 7, "kind": "image", "blocked": False},
    ]
    return buf.getvalue(), files


class ExtractorWorkerTests(unittest.TestCase):
    def test_parse_json_tolerates_markdown_fences(self):
        raw = 'Here is the result:\n```json\n{"schema_version": "0.2", "ok": true}\n```'
        parsed = uw.parse_json(raw)
        self.assertEqual(parsed["schema_version"], "0.2")
        self.assertTrue(parsed["ok"])

    def test_enforce_rules_forces_extracted_and_clears_invalid_sim(self):
        data = {
            "meta": {"platform": {"vehicle_count": {"value": 2, "source_ref": "p.1", "status": "confirmed"}}},
            "subsystems": [
                {"id": "a", "sim": {"type": "conceptual", "template": None, "student_approved": True}},
                {"id": "b", "sim": {"type": "conceptual", "template": "speed_loop", "student_approved": False}},
            ],
        }
        out = uw.enforce_rules(data)
        self.assertEqual(out["meta"]["platform"]["vehicle_count"]["status"], "extracted")
        self.assertIsNone(out["subsystems"][0]["sim"])
        self.assertTrue(out["subsystems"][1]["sim"]["student_approved"])

    def test_output_schema_strips_review_and_unsupported_keywords(self):
        schema_path = os.path.abspath("wp-content/plugins/unfold/schema/project.schema.json")
        with open(schema_path, encoding="utf-8") as fh:
            schema = json.load(fh)
        reduced = uw.output_schema(schema)
        self.assertNotIn("review", reduced["properties"])
        self.assertNotIn("minLength", json.dumps(reduced))

    def test_pdf_text_rejects_binary_garbage(self):
        noisy_pdf = b"%PDF-1.4\n1 0 obj\n<< /Length 40 >>\nstream\n(\xde\xc7#H \xd8F\xe8'O\x1b`\xc5\xfbOo \xb8\xb8Ze)\nendstream\nendobj\n%%EOF"
        txt = uw.pdf_text(noisy_pdf)
        self.assertEqual(txt, "")

    def test_local_rules_extract_produces_valid_structure(self):
        raw_zip, files = make_sample_zip()
        files[0]["path"] = "report.pdf"
        buf = io.BytesIO(raw_zip)
        with zipfile.ZipFile(buf, "a") as z:
            z.writestr("report.pdf", b"%PDF-1.4\nstream\nBT\n(Warehouse Fleet Control)\nET\nendstream\n%%EOF")
        data, meta = uw.local_rules_extract(buf.getvalue(), files, "report.pdf")
        self.assertEqual(meta["model"], "local_rules")
        self.assertEqual(data["schema_version"], "0.2")
        self.assertEqual(data["data_files"][0]["file"], "speed.csv")
        self.assertEqual(data["data_files"][0]["format"], "csv")
        self.assertEqual(data["data_files"][0]["columns"][0]["name"], "t")
        self.assertEqual(data["results"]["media"][0]["file"], "plot1.png")
        self.assertNotIn("type", data["results"]["media"][0])
        self.assertEqual(data["subsystems"][0]["code_files"], ["src/speed_ctrl.py"])

    def test_local_rules_extract_ast_subsystems_connections_and_docx_sections(self):
        buf = io.BytesIO()
        doc_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:p><w:r><w:t>Autonomous QCar Obstacle Avoidance System</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>Abstract</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>This project implements real-time LiDAR obstacle avoidance on QLabs and physical QCar 2 platforms.</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>Objectives</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>1. Detect static obstacles within 1.5 m using LiDAR scans at 10 Hz.</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>Results</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>Success rate: 96%</w:t></w:r></w:p>'
            '</w:body></w:document>'
        )
        docx_buf = io.BytesIO()
        with zipfile.ZipFile(docx_buf, "w") as dz:
            dz.writestr("word/document.xml", doc_xml)

        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("report.docx", docx_buf.getvalue())
            z.writestr("a8_lidar.py", '"""Processes 2D LiDAR scans."""\nLIDAR_RANGE_M = 2.5\n')
            z.writestr("a8_run.py", '"""Main vehicle speed controller."""\nimport a8_lidar\nMAX_SPEED_MPS = 0.6\n')
            z.writestr("make_slides.py", '"""Helper script to generate presentation slides."""\n')
            z.writestr("runs.csv", "t_s,v_mps\n0.0,0.4\n")
            z.writestr("stop_calibration.png", b"PNG")

        files = [
            {"path": "report.docx", "size": 500, "kind": "report", "blocked": False},
            {"path": "a8_lidar.py", "size": 60, "kind": "code", "blocked": False},
            {"path": "a8_run.py", "size": 80, "kind": "code", "blocked": False},
            {"path": "make_slides.py", "size": 50, "kind": "code", "blocked": False},
            {"path": "runs.csv", "size": 30, "kind": "data", "blocked": False},
            {"path": "stop_calibration.png", "size": 10, "kind": "image", "blocked": False},
        ]
        data, _ = uw.local_rules_extract(buf.getvalue(), files, "report.docx")
        sub_ids = [s["id"] for s in data["subsystems"]]
        self.assertIn("perception", sub_ids)
        self.assertIn("control", sub_ids)
        self.assertNotIn("make_slides.py", [f for s in data["subsystems"] for f in s["code_files"]])
        self.assertEqual(data["connections"], [{"from": "perception", "to": "control", "signal": "a8_lidar module data"}])
        self.assertEqual(data["meta"]["platform"]["mode"], "both")
        self.assertIn("python", data["meta"]["platform"]["software_stack"])
        self.assertEqual(data["goal"]["objectives"], ["Detect static obstacles within 1.5 m using LiDAR scans at 10 Hz."])
        self.assertEqual(data["results"]["metrics"][0]["value"]["value"], 96.0)
        self.assertEqual(data["data_files"][0]["format"], "csv")
        self.assertNotIn("type", data["results"]["media"][0])
        for sub in data["subsystems"]:
            self.assertLessEqual(len(sub["name"].split()), 3)

    def test_gemini_client_parses_response(self):
        fake_resp = mock.Mock()
        fake_resp.status_code = 200
        fake_resp.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": '{"schema_version": "0.2", "ok": true}'}]}}],
            "usageMetadata": {"promptTokenCount": 120, "candidatesTokenCount": 30},
        }
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test-key", "UNFOLD_AI_PROVIDER": "gemini"}):
            with mock.patch.object(uw.requests, "post", return_value=fake_resp) as post:
                client = uw.LLMClient("gemini")
                res, meta = client.ask_json("sys", [{"type": "text", "text": "hello"}])
                self.assertTrue(res["ok"])
                self.assertEqual(meta["usage"]["input_tokens"], 120)
                self.assertTrue(post.called)

    def test_gemini_client_retries_transient_503(self):
        err_resp = mock.Mock()
        err_resp.status_code = 503
        ok_resp = mock.Mock()
        ok_resp.status_code = 200
        ok_resp.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": '{"schema_version": "0.2", "ok": true}'}]}}],
            "usageMetadata": {"promptTokenCount": 50, "candidatesTokenCount": 10},
        }
        with mock.patch.object(uw.time, "sleep") as sleep_mock:
            with mock.patch.object(uw.requests, "post", side_effect=[err_resp, ok_resp]) as post:
                client = uw.LLMClient("gemini", api_key="demo-gemini-value-1")
                res, _ = client.ask_json("sys", [{"type": "text", "text": "hello"}])
                self.assertTrue(res["ok"])
                self.assertEqual(post.call_count, 2)
                self.assertTrue(sleep_mock.called)

    def test_ollama_client_parses_response(self):
        fake_resp = mock.Mock()
        fake_resp.status_code = 200
        fake_resp.iter_lines.return_value = [
            json.dumps({"message": {"content": '{"schema_version": "0.2", '}, "done": False}),
            json.dumps({"message": {"content": '"local": true}'}, "done": True, "prompt_eval_count": 80, "eval_count": 20}),
        ]
        with mock.patch.dict(os.environ, {"UNFOLD_AI_PROVIDER": "ollama"}):
            with mock.patch.object(uw.requests, "post", return_value=fake_resp) as post:
                client = uw.LLMClient("ollama")
                res, meta = client.ask_json("sys", [{"type": "text", "text": "hello"}])
                self.assertTrue(res["local"])
                self.assertEqual(meta["usage"]["output_tokens"], 20)
                self.assertTrue(post.call_args.kwargs["stream"])
                self.assertTrue(post.call_args.kwargs["json"]["stream"])
                opts = post.call_args.kwargs["json"]["options"]
                self.assertGreaterEqual(opts["num_ctx"], 8192)
                self.assertGreaterEqual(opts["num_predict"], 2048)
                self.assertEqual(opts["temperature"], 0.1)

    def test_merge_with_skeleton_strips_unknown_root_and_fills_required_sections(self):
        raw_zip, files = make_sample_zip()
        files[0]["path"] = "report.pdf"
        buf = io.BytesIO(raw_zip)
        with zipfile.ZipFile(buf, "a") as z:
            z.writestr("report.pdf", b"%PDF-1.4\nstream\nBT\n(Autonomous Rover)\nET\nendstream\n%%EOF")
        skel, _ = uw.local_rules_extract(buf.getvalue(), files, "report.pdf")

        partial_ai = {
            "project_description": {"project_name": "Autonomous Rover", "project_description": "Clean AI summary."},
            "goal": {"objectives": ["Avoid obstacles cleanly"]},
            "environment": {"map_source": "qlabs_builtin|custom|other|null", "obstacles": "static|dynamic|both|none|null"},
        }
        merged = uw.merge_with_skeleton(partial_ai, skel)
        self.assertNotIn("project_description", merged)
        self.assertEqual(merged["meta"]["title"], "Autonomous Rover")
        self.assertEqual(merged["meta"]["short_description"], "Clean AI summary.")
        self.assertEqual(merged["goal"]["objectives"], ["Avoid obstacles cleanly"])
        self.assertEqual(merged["subsystems"], skel["subsystems"])
        self.assertEqual(merged["data_files"][0]["format"], "csv")
        self.assertNotIn("type", merged["results"]["media"][0])
        self.assertIn(merged["environment"]["map_source"], {"qlabs_builtin", "custom", "physical_track", "other", None})
        self.assertIn(merged["environment"]["obstacles"], {"static", "dynamic", "both", "none", None})

    def test_per_job_credentials_override_environment(self):
        fake_resp = mock.Mock()
        fake_resp.status_code = 200
        fake_resp.json.return_value = {
            "choices": [{"message": {"content": '{"schema_version": "0.2", "byok": true}'}}],
            "usage": {"prompt_tokens": 50, "completion_tokens": 12},
        }
        with mock.patch.dict(os.environ, {"UNFOLD_AI_API_KEY": "env-key", "UNFOLD_AI_BASE_URL": "https://env.example/v1"}):
            with mock.patch.object(uw.requests, "post", return_value=fake_resp) as post:
                client = uw.LLMClient(
                    provider="openai_compat",
                    model="gpt-4.1-mini",
                    api_key="job-secret-key",
                    base_url="https://api.openai.com/v1/",
                )
                res, meta = client.ask_json("sys", [{"type": "text", "text": "hello"}])
                self.assertTrue(res["byok"])
                self.assertEqual(meta["model"], "gpt-4.1-mini")
                self.assertEqual(post.call_args.args[0], "https://api.openai.com/v1/chat/completions")
                self.assertEqual(post.call_args.kwargs["headers"]["Authorization"], "Bearer job-secret-key")

    def test_handle_switches_to_local_rules_for_quick_extract_job(self):
        raw_zip, files = make_sample_zip()
        files[0]["path"] = "report.pdf"
        buf = io.BytesIO(raw_zip)
        with zipfile.ZipFile(buf, "a") as z:
            z.writestr("report.pdf", b"%PDF-1.4 (Quick Test) %%EOF")

        fake_site = mock.Mock()
        fake_site.zip.return_value = buf.getvalue()
        fake_site.result.return_value = {"schema_errors": [], "attached": 1}

        default_client = uw.LLMClient(provider="gemini", api_key="never-used")
        job = {
            "job_id": "job-1",
            "project_id": 99,
            "report": "report.pdf",
            "files": files,
            "schema": {},
            "ai": {"provider": "local_rules", "model": "local_rules", "base_url": "", "api_key": ""},
        }
        uw.handle(fake_site, default_client, job)
        self.assertTrue(fake_site.result.called)
        payload = fake_site.result.call_args.args[1]
        self.assertEqual(payload["meta"]["model"], "local_rules")
        self.assertEqual(payload["data"]["schema_version"], "0.2")
        stages = [call.args[1] for call in fake_site.progress.call_args_list]
        self.assertEqual(stages, ["downloading", "scanning", "ai", "ai", "saving"])

    def test_brief_score_falls_back_to_default_gemini_model_on_timeout(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("report.pdf", b"%PDF-1.4\nstream\nBT\n(Final Study Report)\nET\nendstream\n%%EOF")
            z.writestr("activity_brief.pdf", b"%PDF-1.4\nstream\nBT\n(Requirement 1: Safe stopping)\nET\nendstream\n%%EOF")
        files = [
            {"path": "report.pdf", "size": 100, "kind": "report", "blocked": False},
            {"path": "activity_brief.pdf", "size": 100, "kind": "report", "blocked": False},
        ]
        client = uw.LLMClient("gemini", model="gemini-3.1-pro", api_key="demo-gemini-value-1")
        with mock.patch.object(
            uw.LLMClient,
            "ask_json",
            side_effect=[
                uw.requests.ReadTimeout("timeout"),
                ({"items": [{"text": "Safe stopping", "quote": "Safe stopping", "source": "p.1", "weight": 1}]}, {"model": "gemini-4-hydrogen", "usage": {}}),
                ({"items": [{"id": 0, "verdict": "met", "evidence": "Passed", "where": "Sec 3"}]}, {"model": "gemini-4-hydrogen", "usage": {}}),
            ],
        ):
            score = uw.brief_score(client, buf.getvalue(), files, "report.pdf", "Test")
            self.assertIsNotNone(score)
            self.assertEqual(score["model"], "gemini-4-hydrogen")
            self.assertEqual(score["items"][0]["verdict"], "met")

    def test_build_cover_prompt_uses_required_vector_style(self):
        prompt = uw.build_cover_prompt({
            "meta": {"title": "Autonomous QCar", "short_description": "LiDAR obstacle avoidance"},
        })
        self.assertTrue(prompt.startswith("2D vector illustration of Autonomous QCar - LiDAR obstacle avoidance,"))
        self.assertIn("clean thin grey outlines, soft gradient shading", prompt)
        self.assertIn("isolated on a pure white background.", prompt)

    def test_generate_cover_image_uses_free_fallback_when_no_cloud_image_key(self):
        fake_png = b"\x89PNG\r\n\x1a\n" + b"0" * 2048
        fake_resp = mock.Mock()
        fake_resp.ok = True
        fake_resp.headers = {"Content-Type": "image/png"}
        fake_resp.content = fake_png
        sample = {"meta": {"title": "Fleet Robot", "short_description": "Multi-robot path planning"}}
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("UNFOLD_IMAGE_FALLBACK", None)
            self.assertIsNone(uw.generate_cover_image(uw.LLMClient("local_rules"), sample))
        with mock.patch.dict(os.environ, {"UNFOLD_IMAGE_FALLBACK": "1"}):
            with mock.patch.object(uw.requests, "get", return_value=fake_resp) as get_mock:
                res = uw.generate_cover_image(uw.LLMClient("local_rules"), sample)
                self.assertIsNotNone(res)
                img_bytes, mime, prompt = res
                self.assertEqual(img_bytes, fake_png)
                self.assertEqual(mime, "image/png")
                self.assertIn("Fleet Robot", prompt)
                self.assertTrue(get_mock.called)

    def test_generate_cover_image_uses_gemini_image_model_with_header_key(self):
        import base64 as b64
        fake_png = b"\x89PNG\r\n\x1a\n" + b"1" * 1024
        ok_resp = mock.Mock()
        ok_resp.ok = True
        ok_resp.json.return_value = {
            "candidates": [{"content": {"parts": [{"inlineData": {"mimeType": "image/png", "data": b64.standard_b64encode(fake_png).decode()}}]}}]
        }
        with mock.patch.object(uw.requests, "post", return_value=ok_resp) as post_mock:
            client = uw.LLMClient("gemini", model="gemini-4-hydrogen", api_key="demo-gemini-value-1")
            res = uw.generate_cover_image(client, {"meta": {"title": "Safe Stopping", "short_description": "LiDAR obstacle avoidance"}})
            self.assertIsNotNone(res)
            img_bytes, mime, prompt = res
            self.assertEqual(img_bytes, fake_png)
            self.assertEqual(mime, "image/png")
            self.assertIn("2D vector illustration", prompt)
            self.assertIn("gemini-3.1-pro-image:generateContent", post_mock.call_args.args[0])
            self.assertEqual(post_mock.call_args.kwargs["headers"]["x-goog-api-key"], "demo-gemini-value-1")
            self.assertNotIn("params", post_mock.call_args.kwargs)

        bad_resp = mock.Mock()
        bad_resp.ok = False
        bad_resp.status_code = 400
        with mock.patch.dict(os.environ, {"UNFOLD_IMAGE_FALLBACK": "0"}):
            with mock.patch.object(uw.requests, "post", side_effect=[bad_resp, ok_resp]) as post_mock:
                client = uw.LLMClient("gemini", model="gemini-3.1-flash", api_key="demo-gemini-value-1")
                res = uw.generate_cover_image(client, {"meta": {"title": "Safe Stopping", "short_description": "LiDAR obstacle avoidance"}})
                self.assertIsNotNone(res)
                self.assertIn("gemini-3.1-pro-image:generateContent", post_mock.call_args_list[0].args[0])
                self.assertIn("gemini-3.1-flash-image:generateContent", post_mock.call_args_list[1].args[0])

    def test_generate_cover_image_falls_back_to_pollinations_when_gemini_blocked(self):
        geo_err = mock.Mock(ok=False, status_code=400, text='{"error":{"message":"Image generation is not available in your country."}}')
        quota_err = mock.Mock(ok=False, status_code=429, text='{"error":{"message":"You exceeded your current quota"}}')
        fb_png = b"\x89PNG\r\n\x1a\n" + b"2" * 2048
        fb_ok = mock.Mock(ok=True, status_code=200, headers={"Content-Type": "image/jpeg"}, content=fb_png)

        proj = {
            "meta": {
                "title": "Stop Release During Repeated Crossing Movements",
                "short_description": "This project tests whether requiring 1.0 s of continuous clear LiDAR observation compared with baseline improves safety.",
            },
            "subsystems": [
                {"name": "LiDAR Detector"},
                {"name": "Stop Logic"},
                {"name": "Main Study"},
            ],
        }
        clean_prompt = uw.build_cover_prompt(proj)
        self.assertIn("featuring LiDAR Detector, Stop Logic", clean_prompt)
        self.assertNotIn("Main Study", clean_prompt)
        self.assertNotIn("compared with", clean_prompt)
        self.assertIn("No text, no words, no numbers, no letters.", clean_prompt)

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("UNFOLD_IMAGE_FALLBACK", None)
            with mock.patch.object(uw.requests, "post", side_effect=[geo_err, geo_err, quota_err, quota_err]):
                with mock.patch.object(uw.requests, "get", return_value=fb_ok) as get_mock:
                    with mock.patch.object(uw.time, "sleep"):
                        res = uw.generate_cover_image(uw.LLMClient("gemini", model="gemini-4-hydrogen", api_key="k1"), proj)
                        self.assertIsNotNone(res)
                        self.assertEqual(res[0], fb_png)
                        self.assertIn("image.pollinations.ai/prompt/", get_mock.call_args.args[0])
                        self.assertIn("model=flux", get_mock.call_args.args[0])

            with mock.patch.dict(os.environ, {"UNFOLD_IMAGE_FALLBACK": "0"}):
                with mock.patch.object(uw.requests, "post", side_effect=[geo_err, geo_err, quota_err, quota_err]):
                    with mock.patch.object(uw.requests, "get") as get_mock:
                        self.assertIsNone(uw.generate_cover_image(uw.LLMClient("gemini", model="gemini-4-hydrogen", api_key="k1"), proj))
                        get_mock.assert_not_called()

    def test_build_context_includes_extra_docs_md_csv_stats_and_deep_code(self):
        docx_buf = io.BytesIO()
        doc_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:p><w:r><w:t>Extra appendix DOCX content with sensor specs.</w:t></w:r></w:p>'
            '</w:body></w:document>'
        )
        with zipfile.ZipFile(docx_buf, "w") as dz:
            dz.writestr("word/document.xml", doc_xml)

        py_lines = [f"# line {i}" for i in range(1, 50)]
        py_lines[44] = "DEEP_PARAM_GAIN = 2.75"
        py_src = "\n".join(py_lines)

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("main_report.pdf", b"%PDF-1.4\nstream\nBT\n(Main Report Body)\nET\nendstream\n%%EOF")
            z.writestr("appendix_specs.docx", docx_buf.getvalue())
            z.writestr("slides_summary.pdf", b"%PDF-1.4\nstream\nBT\n(Extra PDF Slides Text)\nET\nendstream\n%%EOF")
            z.writestr("README.md", "# Project Notes\nLiDAR runs at 10 Hz.")
            z.writestr("runs.csv", "t,speed_mps\n0.0,0.2\n0.1,0.4\n0.2,0.6\n")
            z.writestr("controller.py", py_src)

        files = [
            {"path": "main_report.pdf", "size": 100, "kind": "report", "blocked": False},
            {"path": "appendix_specs.docx", "size": 200, "kind": "report", "blocked": False},
            {"path": "slides_summary.pdf", "size": 100, "kind": "report", "blocked": False},
            {"path": "README.md", "size": 50, "kind": "code", "blocked": False},
            {"path": "runs.csv", "size": 60, "kind": "data", "blocked": False},
            {"path": "controller.py", "size": 400, "kind": "code", "blocked": False},
        ]
        ctx = uw.build_context(zipfile.ZipFile(io.BytesIO(buf.getvalue())), files, "main_report.pdf")
        self.assertIn("Extra appendix DOCX content with sensor specs.", ctx)
        self.assertIn("Extra PDF Slides Text", ctx)
        self.assertIn("LiDAR runs at 10 Hz.", ctx)
        self.assertIn("estimated_sample_rate_hz: 10.0", ctx)
        self.assertIn("speed_mps: min=0.2, mean=0.4, max=0.6, last=0.6", ctx)
        self.assertIn("DEEP_PARAM_GAIN = 2.75", ctx)

    def test_merge_with_skeleton_rejects_hallucinated_files_and_preserves_ast_subsystems(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("report.pdf", b"%PDF-1.4\nstream\nBT\n(Obstacle Detection Study)\nET\nendstream\n%%EOF")
            z.writestr("src/a8_lidar.py", '"""Processes 2D LiDAR scans."""\nRANGE_M = 2.0\n')
            z.writestr("src/a8_run.py", '"""Vehicle speed and stop-release control."""\nimport a8_lidar\nMAX_V = 0.5\n')
            z.writestr("logs/speed.csv", "t,v_meas,v_ref\n0.0,0.1,0.5\n0.1,0.5,0.5\n")
            z.writestr("figures/plot1.png", b"PNGDATA")
        files = [
            {"path": "report.pdf", "size": 100, "kind": "report", "blocked": False},
            {"path": "src/a8_lidar.py", "size": 50, "kind": "code", "blocked": False},
            {"path": "src/a8_run.py", "size": 60, "kind": "code", "blocked": False},
            {"path": "logs/speed.csv", "size": 50, "kind": "data", "blocked": False},
            {"path": "figures/plot1.png", "size": 7, "kind": "image", "blocked": False},
        ]
        skel, _ = uw.local_rules_extract(buf.getvalue(), files, "report.pdf")
        stub_ai = {
            "meta": {
                "title": "Object Detection and Safe Stopping",
                "question": "Can software fix bent wheels?",
                "short_description": "Continuous clear observation before releasing a stop.",
            },
            "subsystems": [
                {
                    "id": "perception",
                    "name": "Perception",
                    "plain": "Detects obstacles.",
                    "on": ["lidar"],
                    "category": "perception",
                    "method": "Algorithm or null",
                    "code_files": ["file.py"],
                }
            ],
            "connections": [],
            "data_files": [{"file": "runs.csv", "format": "csv", "columns": [{"name": "time", "unit": "s"}]}],
            "results": {
                "metrics": [{"metric": "Metric 1", "value": {"value": 1, "source_ref": "p. 1", "status": "extracted"}, "unit": "%"}],
                "media": [{"file": "plot.png", "caption": "Caption", "part": None}],
                "limitations": ["Limitation 1"],
                "future_work": ["Future improvement 1"],
            },
        }
        merged = uw.merge_with_skeleton(stub_ai, skel, files=files)
        self.assertIsNone(merged["meta"]["question"])
        sub_ids = {s["id"] for s in merged["subsystems"]}
        self.assertIn("perception", sub_ids)
        self.assertIn("control", sub_ids)
        perc = next(s for s in merged["subsystems"] if s["id"] == "perception")
        self.assertIsNone(perc["method"])
        self.assertNotIn("file.py", perc["code_files"])
        self.assertEqual(perc["code_files"], ["src/a8_lidar.py"])
        self.assertTrue(len(merged["connections"]) > 0)
        self.assertEqual([df["file"] for df in merged["data_files"]], ["speed.csv"])
        self.assertEqual([m["file"] for m in merged["results"]["media"]], ["plot1.png"])
        self.assertEqual(merged["results"]["limitations"], [])
        self.assertEqual(merged["results"]["future_work"], [])
        self.assertEqual(merged["results"]["metrics"], [])

    def test_ollama_json_preserves_context_alongside_long_report(self):
        long_report = "<report name=\"report.pdf\">\n" + ("R" * 12_500) + "\n</report>"
        context_part = "Inventory and stats:\n" + ("C" * 500) + "\nEND_CONTEXT_MARKER"
        fake_resp = mock.Mock()
        fake_resp.status_code = 200
        fake_resp.iter_lines.return_value = [
            json.dumps({"message": {"content": '{"schema_version": "0.2"}'}, "done": True, "prompt_eval_count": 100, "eval_count": 10}),
        ]
        with mock.patch.object(uw.requests, "post", return_value=fake_resp) as post:
            client = uw.LLMClient("ollama")
            client.ask_json("sys", [{"type": "text", "text": long_report}, {"type": "text", "text": context_part}])
            sent_user = post.call_args.kwargs["json"]["messages"][1]["content"]
            self.assertIn("END_CONTEXT_MARKER", sent_user)

    def test_parse_json_strips_think_tags(self):
        raw = '<think>First check the sensor rates and subsystems.\nThen emit JSON.</think>\n{"schema_version": "0.2", "ok": true}'
        parsed = uw.parse_json(raw)
        self.assertEqual(parsed["schema_version"], "0.2")
        self.assertTrue(parsed["ok"])

    def test_ollama_thinking_model_enables_think_and_full_schema(self):
        schema_path = os.path.abspath("wp-content/plugins/unfold/schema/project.schema.json")
        with open(schema_path, encoding="utf-8") as fh:
            schema = json.load(fh)

        raw_zip, files = make_sample_zip()
        files[0]["path"] = "report.pdf"
        buf = io.BytesIO(raw_zip)
        with zipfile.ZipFile(buf, "a") as z:
            z.writestr("report.pdf", b"%PDF-1.4\nstream\nBT\n(Autonomous Fleet Control)\nET\nendstream\n%%EOF")

        fake_resp = mock.Mock()
        fake_resp.status_code = 200
        fake_resp.iter_lines.return_value = [
            json.dumps({"message": {"thinking": "Analyzing subsystems carefully..."}, "done": False}),
            json.dumps({"message": {"content": '{"schema_version": "0.2", "meta": {"title": "Fleet"}}'}, "done": True, "prompt_eval_count": 200, "eval_count": 40}),
        ]

        with mock.patch.object(uw.requests, "post", return_value=fake_resp) as post:
            qwen3 = uw.LLMClient("ollama", model="qwen3:14b")
            qwen3.ask_json("sys", [{"type": "text", "text": "hello"}])
            q3_payload = post.call_args.kwargs["json"]
            self.assertTrue(q3_payload.get("think"))
            self.assertGreaterEqual(q3_payload["options"]["num_ctx"], 16384)
            self.assertGreaterEqual(q3_payload["options"]["num_predict"], 8192)

            post.reset_mock()
            llama3 = uw.LLMClient("ollama", model="llama3.1:8b")
            llama3.ask_json("sys", [{"type": "text", "text": "hello"}])
            l3_payload = post.call_args.kwargs["json"]
            self.assertNotIn("think", l3_payload)

            with mock.patch.object(uw.LLMClient, "ask_json", return_value=({"schema_version": "0.2"}, {"model": "qwen3:14b", "usage": {"input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 0}})) as ask_mock:
                uw.extract_project(qwen3, buf.getvalue(), files, "report.pdf", schema)
                self.assertIn('"properties"', ask_mock.call_args.args[0])
                uw.extract_project(llama3, buf.getvalue(), files, "report.pdf", schema)
                self.assertIn("NEVER invent filenames", ask_mock.call_args.args[0])

    def test_enforce_rules_clamps_question_headline_and_dangling_subsystems(self):
        long_q = (
            "Does requiring sustained observed clearance before releasing a stop reduce unsafe restarts compared with immediate?"
        )
        self.assertGreater(len(long_q), 90)
        data = {
            "meta": {
                "question": long_q,
                "headline": "Some raw string instead of structured headline",
            },
            "subsystems": [
                {"id": "lidar_detect", "name": "LiDAR Obstacle Detector", "plain": "Detects obstacles reliably along the lane."},
            ],
            "connections": [
                {"from": "lidar_detect", "to": "control", "signal": "distance"},
            ],
            "sensors": [
                {"type": "lidar", "used_by": ["lidar_detect", "control"]},
            ],
            "data_files": [
                {"file": "runs.csv", "subsystem": "control", "format": "csv"},
            ],
            "results": {
                "media": [
                    {"file": "fig1.png", "part": "ghost"},
                ],
            },
        }
        out = uw.enforce_rules(data)
        self.assertLessEqual(len(out["meta"]["question"]), 90)
        self.assertTrue(out["meta"]["question"].endswith("?"))
        self.assertIsNone(out["meta"]["headline"])
        self.assertIsNone(out["data_files"][0]["subsystem"])
        self.assertIsNone(out["results"]["media"][0]["part"])
        self.assertEqual(out["connections"], [])
        self.assertEqual(out["sensors"][0]["used_by"], ["lidar_detect"])

    def test_gemini_4_filters_thought_parts_sets_thinking_config_and_falls_back(self):
        not_found = mock.Mock(ok=False, status_code=404, headers={}, text='{"error":{"message":"Model not found"}}')
        not_found.json.return_value = {"error": {"message": "Model not found"}}
        rate_limited = mock.Mock(ok=False, status_code=429, headers={"Retry-After": "1"}, text='{"error":{"message":"Quota"}}')
        ok_resp = mock.Mock(ok=True, status_code=200, headers={})
        ok_resp.json.return_value = {
            "candidates": [{
                "content": {
                    "parts": [
                        {"thought": True, "text": "Let me analyze {broken json..."},
                        {"text": '{"schema_version": "0.2", "ok": true}'},
                    ]
                }
            }],
            "usageMetadata": {"promptTokenCount": 42, "candidatesTokenCount": 12},
        }
        with mock.patch.object(uw.time, "sleep") as sleep_mock:
            with mock.patch.object(uw.requests, "post", side_effect=[rate_limited, ok_resp]) as post:
                client = uw.LLMClient("gemini", model="gemini-4-hydrogen", api_key="demo-gemini-value-1")
                res, meta = client.ask_json("sys", [{"type": "text", "text": "hello"}])
                self.assertTrue(res["ok"])
                self.assertEqual(meta["model"], "gemini-4-hydrogen")
                gen_cfg = post.call_args.kwargs["json"]["generationConfig"]
                self.assertNotIn("temperature", gen_cfg)
                self.assertEqual(gen_cfg["thinkingConfig"]["thinkingLevel"], "medium")
                self.assertTrue(sleep_mock.called)

        with mock.patch.object(uw.requests, "post", side_effect=[not_found, ok_resp]) as post2:
            client = uw.LLMClient("gemini", model="gemini-4-hydrogen", api_key="demo-gemini-value-1")
            res, meta = client.ask_json("sys", [{"type": "text", "text": "hello"}])
            self.assertTrue(res["ok"])
            self.assertEqual(meta["model"], "gemini-3.1-pro")
            self.assertIn("gemini-3.1-pro:generateContent", post2.call_args_list[1].args[0])

    def test_ssrf_validation_and_docx_table_attributes(self):
        for bad_url in ("http://127.0.0.1:8080/v1", "https://169.254.169.254/latest", "https://10.0.0.5/v1", "https://internal.local/v1"):
            with self.assertRaises(ValueError):
                uw.LLMClient("openai_compat", api_key="k", base_url=bad_url)
        with self.assertRaises(ValueError):
            uw.LLMClient("gemini", model="../../bad", api_key="k")

        docx_buf = io.BytesIO()
        xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:tbl w:id="1"><w:tr><w:tc w:val="a"><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>'
            '<w:tc w:val="b"><w:p><w:r><w:t>98%</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
            '</w:body></w:document>'
        )
        with zipfile.ZipFile(docx_buf, "w") as dz:
            dz.writestr("word/document.xml", xml)
        self.assertIn("Metric | 98%", uw.docx_text(docx_buf.getvalue()))

    def test_ollama_stays_offline_without_pollinations_opt_in(self):
        sample = {"meta": {"title": "Offline Rover", "short_description": "Local test"}}
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("UNFOLD_IMAGE_FALLBACK", None)
            with mock.patch.object(uw.requests, "get") as get_mock:
                self.assertIsNone(uw.generate_cover_image(uw.LLMClient("ollama"), sample))
                get_mock.assert_not_called()

    def test_openai_compat_retries_on_413_and_json_validate_failed_and_uses_tight_groq_budget(self):
        client = uw.LLMClient(
            "openai_compat",
            model="openai/gpt-oss-120b",
            api_key="demo-openai-key-1234",
            base_url="https://api.groq.com/openai/v1",
        )
        self.assertTrue(client._is_tight_tpm_openai())

        too_large = mock.Mock(ok=False, status_code=413, headers={}, text='{"error":{"message":"Request too large"}}')
        too_large.json.return_value = {"error": {"message": "Request too large"}}
        bad_json_mode = mock.Mock(ok=False, status_code=400, headers={}, text='{"error":{"message":"json_validate_failed"}}')
        bad_json_mode.json.return_value = {"error": {"message": "json_validate_failed"}}
        ok_resp = mock.Mock(ok=True, status_code=200, headers={})
        ok_resp.json.return_value = {
            "choices": [{"message": {"content": '{"schema_version":"0.2","ok":true}'}}],
            "usage": {"prompt_tokens": 900, "completion_tokens": 50},
        }

        long_parts = [{"type": "text", "text": "context line " * 1100}]
        with mock.patch.object(uw.requests, "post", side_effect=[too_large, bad_json_mode, ok_resp]) as post:
            res, meta = client.ask_json("sys", long_parts, max_tokens=16384)
        self.assertTrue(res["ok"])
        self.assertEqual(meta["model"], "openai/gpt-oss-120b")
        self.assertEqual(post.call_count, 3)
        self.assertEqual(post.call_args_list[0].kwargs["json"]["response_format"], {"type": "json_object"})
        self.assertNotIn("response_format", post.call_args_list[2].kwargs["json"])
        self.assertLess(
            len(post.call_args_list[2].kwargs["json"]["messages"][1]["content"]),
            len(post.call_args_list[0].kwargs["json"]["messages"][1]["content"]),
        )

    def test_build_context_skips_reference_papers_and_prioritizes_project_docs(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("proj/report.docx", b"stub")
            z.writestr("proj/reference/papers/P1_paper.pdf", b"%PDF-1.4\nBT /F1 12 Tf (Reciprocal Collision Avoidance Paper Abstract) Tj ET")
            z.writestr("proj/reference/old/legacy.py", "def old_helper():\n    return 1\n")
            z.writestr("proj/START_HERE.md", "# Team 08 Warehouse Forklift\nAutonomous QCar 2 forklift project.\n")
            z.writestr("proj/code/f10_brain.py", "def decide_motion():\n    return 'go'\n")
        buf.seek(0)
        with zipfile.ZipFile(buf) as z:
            files = [
                {"path": "proj/report.docx", "size": 4, "kind": "report"},
                {"path": "proj/reference/papers/P1_paper.pdf", "size": 80, "kind": "report"},
                {"path": "proj/reference/old/legacy.py", "size": 30, "kind": "code"},
                {"path": "proj/START_HERE.md", "size": 80, "kind": "other"},
                {"path": "proj/code/f10_brain.py", "size": 40, "kind": "code"},
            ]
            ctx = uw.build_context(z, files, "proj/report.docx", max_chars=9_000)
        self.assertNotIn("Reciprocal Collision Avoidance Paper Abstract", ctx)
        self.assertIn("Team 08 Warehouse Forklift", ctx)
        self.assertIn("def decide_motion()", ctx)
        self.assertNotIn("def old_helper()", ctx)

    def test_merge_with_skeleton_normalizes_string_inputs_outputs_and_parameters(self):
        skel = {
            "schema_version": "0.2",
            "meta": {"title": "Lab 9", "credit": None, "question": None, "headline": None, "short_description": None, "platform": {"mode": "qlabs_sim", "vehicle_count": uw._tracked_null(), "software_stack": ["python"]}, "keywords": []},
            "goal": {"problem_statement": None, "objectives": [], "success_criteria": []},
            "environment": {"scenario": None, "map_source": None, "map_file": None, "obstacles": None, "other_agents": None},
            "sensors": [],
            "subsystems": [],
            "connections": [],
            "data_files": [],
            "results": {"metrics": [], "media": [], "limitations": [], "future_work": []},
        }
        ai = {
            "schema_version": "0.2",
            "subsystems": [{
                "id": "blur_fault",
                "name": "Blur fault",
                "plain": "Adds horizontal blur.",
                "on": ["compute"],
                "category": "perception",
                "inputs": ["rgb_camera", {"name": "kernel_w", "unit": "px", "from": "config", "extra": 1}],
                "outputs": ["blurred_frame"],
                "parameters": [{"name": "sigma", "value": 5, "unit": "px", "extra": "drop"}],
                "code_files": [],
            }],
        }
        merged = uw.merge_with_skeleton(ai, skel)
        sub = merged["subsystems"][0]
        self.assertEqual(sub["inputs"], [
            {"name": "rgb_camera", "unit": None, "from": None},
            {"name": "kernel_w", "unit": "px", "from": "config"},
        ])
        self.assertEqual(sub["outputs"], [{"name": "blurred_frame", "unit": None, "to": None}])
        self.assertEqual(sub["parameters"], [{"name": "sigma", "value": 5, "unit": "px", "source_ref": None, "status": "extracted"}])

    def test_merge_with_skeleton_unwraps_wrapped_strings_and_wraps_bare_target(self):
        skel = {
            "schema_version": "0.2",
            "meta": {"title": "Lab 6", "credit": None, "question": None, "headline": None, "short_description": None, "platform": {"mode": "qlabs_sim", "vehicle_count": uw._tracked_null(), "software_stack": ["python"]}, "keywords": []},
            "goal": {"problem_statement": None, "objectives": [], "success_criteria": []},
            "environment": {"scenario": None, "map_source": None, "map_file": None, "obstacles": None, "other_agents": None},
            "sensors": [],
            "subsystems": [],
            "connections": [],
            "data_files": [],
            "results": {"metrics": [], "media": [], "limitations": [], "future_work": []},
        }
        ai = {
            "schema_version": "0.2",
            "meta": {
                "title": {"value": "Activity 6 Bias Study", "source_ref": "p. 1", "status": "extracted"},
                "question": {"value": "Does bias compensation lower tracking loss?", "source_ref": "p. 1", "status": "extracted"},
                "short_description": {"value": "Paired QCar 2 study comparing Method A and B.", "source_ref": "p. 1", "status": "extracted"},
            },
            "goal": {
                "problem_statement": {"value": "Steering offset creates steady lateral error.", "source_ref": "p. 1", "status": "extracted"},
                "success_criteria": [{"metric": "Mean reduction", "target": 0.005, "unit": "m"}],
            },
        }
        merged = uw.merge_with_skeleton(ai, skel)
        self.assertEqual(merged["meta"]["title"], "Activity 6 Bias Study")
        self.assertEqual(merged["meta"]["question"], "Does bias compensation lower tracking loss?")
        self.assertEqual(merged["goal"]["problem_statement"], "Steering offset creates steady lateral error.")
        self.assertEqual(merged["goal"]["success_criteria"][0]["target"]["value"], 0.005)
        self.assertEqual(merged["goal"]["success_criteria"][0]["target"]["status"], "extracted")


if __name__ == "__main__":
    unittest.main()
