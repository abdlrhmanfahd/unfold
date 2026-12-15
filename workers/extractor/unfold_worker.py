"""Unfold extraction worker (free-AI and local-ready).

Pulls extraction jobs from the Unfold WordPress site, reads the project report and
files using a free AI provider (Google Gemini Free Tier, local Ollama, OpenAI-compatible
free endpoints like Groq/OpenRouter, or zero-AI deterministic local fallback), and sends
back a project description matching the Unfold JSON Schema.

Environment:
  UNFOLD_SITE          Site URL, e.g. http://localhost:8881
  UNFOLD_WORKER_TOKEN  Token from wp-admin -> Projects -> Settings (or worker-token.txt)
  UNFOLD_AI_PROVIDER   gemini | ollama | openai_compat | local_rules | anthropic (auto-detected if unset)
  GEMINI_API_KEY       Free-tier key from Google AI Studio (or gemini-key.txt)
  UNFOLD_OLLAMA_URL    Ollama endpoint (default http://localhost:11434)
  UNFOLD_AI_MODEL      Override default model for the active provider
  UNFOLD_AI_BASE_URL   Base URL for openai_compat (e.g. https://api.groq.com/openai/v1)
  UNFOLD_AI_API_KEY    API key for openai_compat
"""

from __future__ import annotations

import argparse
import ast
import base64
import copy
import csv
import html
import io
import ipaddress
import json
import logging
import math
import os
import re
import socket
import sys
import time
import zipfile
import zlib
from pathlib import PurePosixPath
from urllib.parse import quote, urlparse

import requests

DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen"
GEMINI_FALLBACK_MODELS = ("gemini-4-hydrogen", "gemini-3.1-pro", "gemini-3.1-flash", "gemini-3.1-flash-lite")
DEFAULT_OLLAMA_URL = "http://localhost:11434"
DEFAULT_OLLAMA_MODEL = "qwen3:8b"
DEFAULT_OPENAI_MODEL = "llama-3.3-70b-versatile"
DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6"
_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9._:\-/]{1,128}$")

_THINKING_MODEL_RE = re.compile(r"(?:^|/)(?:qwen3|deepseek-r1|qwq|gpt-oss|phi4-reasoning|cogito)", re.I)
_REFERENCE_PATH_RE = re.compile(r"(?:^|/)(?:reference|references|papers|literature|reading|citations|third_party|vendor)/", re.I)


def _is_thinking_model(model: str) -> bool:
    """Return True when the active Ollama model supports native reasoning traces."""
    override = os.environ.get("UNFOLD_OLLAMA_THINK")
    if override == "1":
        return True
    if override == "0":
        return False
    return bool(_THINKING_MODEL_RE.search((model or "").strip()))

POLL_SECONDS = 10
MAX_PDF_BYTES = 30 * 1024 * 1024
MAX_TEXT_BYTES = 2 * 1024 * 1024
MAX_DOCX_XML_BYTES = 10 * 1024 * 1024
MAX_ZIP_DOWNLOAD_BYTES = int(os.environ.get("UNFOLD_MAX_ZIP_BYTES", str(1024 * 1024 * 1024)))
MAX_CONTEXT_CHARS = 120_000
BRIEF_VERSION = "1"

log = logging.getLogger("unfold-worker")

SYSTEM_PROMPT = """You turn an engineering project's report and files into a structured \
project description for Unfold, a website that presents projects as interactive, explorable systems: \
a block diagram of subsystems, each with its equations and parameters, plus results compared with targets.

Your output is reviewed by the people who did the project, who confirm or correct every value. Your job is to be faithful \
to what the report says, never to complete it.

The rule that matters most: never guess. Any number, name, or fact the report and files do not state \
is null. A plausible typical value is still a guess. Never fill team names, IDs, terms, or dates from \
placeholders such as "[TEAM TO COMPLETE]" - those are null.

How to fill the description:
- Tracked values ({value, source_ref, status}): value is the number exactly as reported (convert to SI \
units only when the report gives the unit), source_ref says where it comes from in the report \
("Sec 2.1, settings table", "p.4, Table 2", "Appendix A") or in a file ("p8_config.json"), and status \
is always "extracted". If the value is not stated: value null, source_ref null.
- Every project runs on a Quanser QCar 2. Subsystems are the software parts that run on the car \
(estimation, planning, control, safety logic...). Test procedures such as calibration runs, scoring \
or statistics are not parts: describe them in the goal, descriptions and results instead. Use short ids \
(lowercase, digits, underscores, e.g. "speed_ctrl"). name: what the part is in 1-3 plain words \
("Speed controller", "Position tracker"); the technical method goes in method ("PI control", "EKF"). \
plain: what it does in one short line under 10 words ("Holds the car at 0.6 m/s."). Describe each in \
2-4 plain sentences a non-specialist engineer can follow. Only list equations that appear in the report, \
as LaTeX. Only list parameters with values the report or config files give.
- on: the QCar 2 hardware the part runs on, reads or drives, from: chassis, wheels, servo (steering), \
motor (drive), encoder (speed), battery, board (main board), imu, compute (Jetson computer), lidar, \
depth (RealSense depth camera), csi (360 cameras), lights, wifi.
- meta.question: the project's question in one short plain line (at most 90 characters, e.g. "Can software fix bent wheels?"). \
meta.short_description: always write it - 2-3 plain sentences shown right under the title on the \
project page: what the project builds or tests, how, and on what (a non-specialist must follow it), from \
the report only. meta.headline: the one primary evaluation result that answers it (always pick the main \
overall objective/loss/safety benchmark from the abstract or primary results table before secondary counts), \
as before/after numbers from the report with a short label (at most 60 characters, e.g. \
"Mean paired block loss, immediate -> 1.0 s dwell"); null if the report has no such pair.
- sim: choose a template only when it models the part; otherwise null. Templates and their inputs:
  * path_follow (Stanley-type steering along a route, with an optional steering bias and its correction). \
Inputs: k, v_soft, dmax (rad), b (bias, rad), bhat (correction, rad), ref_off (m), corridor (m), \
duration (s), wheelbase (m), lr_frac, start_lateral (m), start_heading (rad), v_ref (m/s). \
Data: role "route" (CSV with x, y columns), role "speed" (CSV with time and measured speed), \
role "run" (CSV with time and signed lateral error, one per recorded run, with a label such as \
"Recorded: no fix" and set listing the inputs that run used, e.g. bhat = 0).
  * speed_loop (PI speed control with anti-windup). Inputs: v_ref, kp, ki, umax. Data: role "run" \
(CSV with time and measured speed).
  * lidar_aeb (2D RPLiDAR obstacle detection & emergency braking). Inputs: v_init, d_obs, d_stop, \
a_brake, latency, noise. Optional data: role "run" (CSV with time and obstacle distance).
  * vision_gate (Camera perception with confidence threshold & temporal frame voting). Inputs: \
conf_thresh, confirm_frames, fps, blur, v_car. Optional data: role "run" (CSV with time and confidence).
  * lane_keep (Vision pure-pursuit lane keeping). Inputs: lookahead, k_lat, lane_width, v_ref, \
occlusion, cam_bias. Optional data: role "run" (CSV with time and lateral error).
  * localization_ekf (Wheel odometry + IMU + LiDAR EKF pose drift). Inputs: wheel_slip, imu_bias, \
scan_rate, scan_drop, r_meas. Optional data: role "route" and role "run" (CSV with time and error).
  * mission_fsm (Intersection / stop-sign / traffic-light FSM). Inputs: v_approach, d_stop_line, \
stop_hold, signal_delay, a_brake, red_duration. Optional data: role "run" (CSV with time and speed).
  Every input is a tracked value from the report, a config file or a log's metadata file, with its \
source_ref; leave out inputs no file gives. data[].file is the exact path from the inventory and \
columns are exact header names, time first. type is "data_backed" when at least one run is given, \
else "conceptual". student_approved is true (the owner unticks it if the simulation is wrong).
- Connections: one entry for each signal that flows from one subsystem to another, so a block \
diagram can be drawn. Every from/to must be a subsystem id.
- Inputs/outputs: "from"/"to" is a subsystem id, a sensor type (lidar, rgb_camera, depth_camera, imu, \
wheel_encoder), "actuator", or a short plain name.
- Sensors: only sensors the project uses; used_by lists subsystem ids.
- data_files: only files that exist in the inventory, with their exact file name. For CSV files list \
the 1-4 columns worth plotting (first one is the x axis), using the exact header names shown. \
Prefer a few representative files over hundreds of repeated logs.
- results.media: only image or video files that exist in the inventory, with exact file names; use the \
report's figure captions when they match. part is the subsystem id the figure or video shows, or null when it shows the whole project.
- goal.success_criteria and results.metrics: use the same metric wording in both when a result answers \
a target, so they can be compared.
- results.limitations and future_work: as the report states them.
- Text may use inline LaTeX between $...$ for symbols (e.g. "$\\hat{b}$").
- Describe the project itself. Never mention the team, group, members, course, term or university in \
any text.
- schema_version is "0.2"."""

UNSUPPORTED = {"minLength", "maxLength", "minimum", "maximum", "pattern", "minItems", "maxItems", "$schema", "$id", "title"}


def output_schema(project_schema: dict) -> dict:
    """The Unfold JSON Schema, reduced to what structured outputs accept."""
    s = copy.deepcopy(project_schema)

    def clean(node):
        if isinstance(node, list):
            return [clean(n) for n in node]
        if not isinstance(node, dict):
            return node
        props = node.get("properties")
        node = {k: clean(v) for k, v in node.items() if k not in UNSUPPORTED and k != "properties"}
        if isinstance(props, dict):
            node["properties"] = {k: clean(v) for k, v in props.items()}
        t = node.get("type")
        if isinstance(t, list):
            enum = node.pop("enum", None)
            node.pop("type")
            variants = []
            for one in t:
                v = {"type": one}
                if enum is not None and one != "null":
                    v["enum"] = [e for e in enum if e is not None]
                if one == "object":
                    for k in ("properties", "required", "additionalProperties"):
                        if k in node:
                            v[k] = node.pop(k)
                if one == "array" and "items" in node:
                    v["items"] = node.pop("items")
                variants.append(v)
            node["anyOf"] = variants
        if node.get("type") == "object" or "properties" in node:
            props = node.get("properties", {})
            node["required"] = list(props.keys())
            node["additionalProperties"] = False
        for v in node.get("anyOf", []):
            if v.get("type") == "object" and "properties" in v:
                v["required"] = list(v["properties"].keys())
                v["additionalProperties"] = False
        return node

    s = clean(s)
    s["properties"].pop("review", None)
    s["required"] = [k for k in s["required"] if k != "review"]
    meta = s["properties"]["meta"]
    for k in ("term", "team", "credit"):
        meta["properties"].pop(k, None)
    meta["required"] = [k for k in meta["required"] if k not in ("term", "team", "credit")]
    s["$defs"] = s.pop("$defs")
    return s


TEXT_RUN = re.compile(r"<w:t(?:\s[^>]*)?>(.*?)</w:t>", flags=re.S)


def _read_zip_limited(z: zipfile.ZipFile, path: str, limit: int) -> bytes:
    """Read at most `limit` bytes from a ZIP member, raising ValueError if exceeded."""
    with z.open(path) as fh:
        data = fh.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"{path} exceeds maximum allowed size ({human_size(limit)}).")
    return data


def docx_text(data: bytes) -> str:
    """Paragraph and table text from a .docx, in document order."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        xml = _read_zip_limited(z, "word/document.xml", MAX_DOCX_XML_BYTES).decode("utf-8", "replace")
    out = []
    for block in re.findall(r"<w:p[ >].*?</w:p>|<w:tbl[ >].*?</w:tbl>", xml, flags=re.S):
        if block.startswith("<w:tbl"):
            for row in re.findall(r"<w:tr[ >].*?</w:tr>", block, flags=re.S):
                cells = ["".join(TEXT_RUN.findall(c)) for c in re.findall(r"<w:tc[ >].*?</w:tc>", row, flags=re.S)]
                out.append(" | ".join(html.unescape(c).strip() for c in cells))
        else:
            t = html.unescape("".join(TEXT_RUN.findall(block)))
            if t.strip():
                out.append(t)
    return "\n".join(out)


def _is_clean_text_chunk(text: str) -> bool:
    """True when text looks like readable language rather than raw compressed/binary bytes."""
    s = (text or "").strip()
    if len(s) < 3:
        return False
    # Reject strings containing control characters or heavy extended-Latin1 binary noise.
    bad = sum(1 for ch in s if (ord(ch) < 32 and ch not in "\n\r\t") or ord(ch) > 126)
    if bad / len(s) > 0.08:
        return False
    good = sum(1 for ch in s if ch.isalnum() or ch in " \n\r\t.,;:!?()-_/+*=%[]'\"")
    if good / len(s) < 0.78:
        return False
    return bool(re.search(r"[A-Za-z]{2,}", s))


def _pdf_literal_strings(stream_bytes: bytes) -> list[str]:
    """Pull readable literal strings out of PDF BT..ET text blocks."""
    out: list[str] = []
    blocks = re.findall(rb"BT\b(.*?)\bET", stream_bytes, flags=re.S) or [stream_bytes]
    for blk in blocks:
        for raw in re.findall(rb"\(([^()]{3,240})\)", blk):
            # Ignore octal/binary escapes and non-ASCII junk.
            decoded = re.sub(r"\\[nrtbf\\()]", " ", raw.decode("latin1", "ignore"))
            decoded = re.sub(r"\s+", " ", decoded).strip()
            if _is_clean_text_chunk(decoded):
                out.append(decoded)
    return out


def pdf_text(data: bytes, max_chars: int = 120_000) -> str:
    """Extract readable text from a PDF, never returning compressed binary gibberish."""
    try:
        from pypdf import PdfReader  # type: ignore
        reader = PdfReader(io.BytesIO(data))
        chunks = []
        total = 0
        for idx, page in enumerate(reader.pages, start=1):
            t = (page.extract_text() or "").replace("\x00", " ").strip()
            if t and _is_clean_text_chunk(t):
                chunk = f"[Page {idx}]\n{t}"
                chunks.append(chunk)
                total += len(chunk)
                if total >= max_chars:
                    break
        if chunks:
            return "\n\n".join(chunks)[:max_chars]
    except Exception:  # noqa: BLE001
        pass

    # Safe fallback: only read BT..ET text operators inside decompressed or plain streams.
    collected: list[str] = []
    for raw_stream in re.findall(rb"stream\r?\n(.*?)\r?\nendstream", data, flags=re.S):
        candidate = raw_stream
        try:
            candidate = zlib.decompress(raw_stream)
        except Exception:  # noqa: BLE001
            pass
        collected.extend(_pdf_literal_strings(candidate))
        if sum(len(c) for c in collected) >= max_chars:
            break
    if not collected and b"BT" in data:
        collected.extend(_pdf_literal_strings(data))
    text = re.sub(r"\s+", " ", " ".join(collected)).strip()
    return text[:max_chars] if _is_clean_text_chunk(text) else ""


def human_size(n: int) -> str:
    return f"{n / 1048576:.1f} MB" if n > 1048576 else f"{max(1, n // 1024)} KB"


def _summarize_csv(z: zipfile.ZipFile, path: str) -> str:
    """Summarize headers, sample rows, numeric min/mean/max, and sample rate from a CSV/TSV."""
    delim = "\t" if path.lower().endswith(".tsv") else ","
    try:
        with z.open(path) as fh:
            raw_bytes = fh.read(262_144)
    except Exception:  # noqa: BLE001
        return ""
    raw = raw_bytes.decode("utf-8", "replace")
    lines = raw.splitlines()
    if len(raw_bytes) == 262_144 and len(lines) > 2:
        lines = lines[:-1]
    rows = list(csv.reader(lines[:2001], delimiter=delim))
    if not rows:
        return ""
    header = [c.strip() for c in rows[0][:12]]
    data_rows = rows[1:]
    out = [f"columns: {', '.join(header)} (sampled rows: {len(data_rows)})"]
    for row in data_rows[:3]:
        out.append("  sample: " + ", ".join(c.strip()[:60] for c in row[:12]))

    stats_lines = []
    time_names = {"t", "time", "t_s", "timestamp", "t_send", "t_req", "sec"}
    sample_hz = None
    for idx, col in enumerate(header):
        vals: list[float] = []
        for row in data_rows:
            if idx >= len(row):
                continue
            try:
                v = float(row[idx].strip())
            except ValueError:
                continue
            if math.isfinite(v):
                vals.append(v)
        if not vals:
            continue
        if sample_hz is None and col.lower() in time_names and len(vals) >= 2:
            dts = [vals[i + 1] - vals[i] for i in range(len(vals) - 1) if vals[i + 1] > vals[i]]
            if dts:
                avg_dt = sum(dts) / len(dts)
                if avg_dt > 0:
                    sample_hz = round(1.0 / avg_dt, 2)
        stats_lines.append(
            f"  {col}: min={min(vals):.4g}, mean={sum(vals) / len(vals):.4g}, max={max(vals):.4g}, last={vals[-1]:.4g}"
        )
    if sample_hz is not None:
        out.append(f"estimated_sample_rate_hz: {sample_hz}")
    if stats_lines:
        out.append("numeric_summary:\n" + "\n".join(stats_lines))
    return "\n".join(out)


def build_context(z: zipfile.ZipFile, files: list[dict], report: str | None, max_chars: int = MAX_CONTEXT_CHARS) -> str:
    """Inventory plus extra PDFs/DOCXs, MD files, CSV stats, and runtime code within budget."""
    parts: list[str] = []
    budget = int(max_chars)

    def add(title: str, body: str) -> bool:
        nonlocal budget
        clean = (body or "").strip()
        if not clean:
            return False
        chunk = f'<file name="{title}">\n{clean}\n</file>\n'
        if len(chunk) > budget:
            return False
        parts.append(chunk)
        budget -= len(chunk)
        return True

    by_dir: dict[str, list[dict]] = {}
    for f in files:
        by_dir.setdefault(str(PurePosixPath(f["path"]).parent), []).append(f)
    inv = []
    for d, items in sorted(by_dir.items()):
        if len(items) > 12:
            kinds: dict[str, int] = {}
            for it in items:
                kinds[it["kind"]] = kinds.get(it["kind"], 0) + 1
            examples = ", ".join(PurePosixPath(it["path"]).name for it in items[:4])
            inv.append(f"{d}/ - {len(items)} files ({', '.join(f'{v} {k}' for k, v in kinds.items())}), e.g. {examples}, ...")
        else:
            for it in items:
                inv.append(f"{it['path']}  [{it['kind']}, {human_size(it['size'])}]")
    inv_cap = min(25_000, max(1200, int(max_chars) // 3))
    inventory = "\n".join(inv)[:inv_cap]
    parts.append(f"<inventory count=\"{len(files)}\">\n{inventory}\n</inventory>\n")
    budget -= len(inventory)

    readable = {f["path"]: f for f in files if not f.get("blocked")}

    def _add_extra_docs() -> None:
        # Extra PDF / DOCX documents besides the primary report, skipping reference papers/literature.
        extra_docs = [
            (p, f) for p, f in readable.items()
            if p != report
            and not _REFERENCE_PATH_RE.search(p)
            and p.lower().endswith((".pdf", ".docx"))
            and f["size"] <= MAX_PDF_BYTES
        ]

        def _doc_priority(item: tuple[str, dict]) -> tuple[int, str]:
            low = item[0].lower()
            score = 0
            if any(k in low for k in ("report", "result", "appendix", "slide", "summary", "design", "analysis", "final", "problem", "method")):
                score -= 20
            if any(k in low for k in ("template", "rubric", "blank")):
                score += 20
            return (score, low)

        doc_cap = 3_000 if max_chars <= 16_000 else 12_000
        added_docs = 0
        for path, _f in sorted(extra_docs, key=_doc_priority):
            try:
                raw_doc = _read_zip_limited(z, path, MAX_PDF_BYTES)
                doc_txt = pdf_text(raw_doc, max_chars=doc_cap) if path.lower().endswith(".pdf") else docx_text(raw_doc)[:doc_cap]
            except Exception:  # noqa: BLE001
                doc_txt = ""
            if doc_txt and add(path, doc_txt):
                added_docs += 1
            if added_docs >= 4:
                break

    if max_chars > 16_000:
        _add_extra_docs()

    doc_items = []
    for path, f in readable.items():
        name = PurePosixPath(path).name.lower()
        if path == report:
            continue
        if ((name.startswith("readme") or name.endswith(".md")) and f["size"] < 40_000) or (
            name.endswith(".json") and f["size"] < 16_000 and any(k in name for k in ("config", "calibration", "result", "analysis", "metric"))
        ):
            doc_items.append((path, f))

    def _md_priority(item: tuple[str, dict]) -> tuple[int, int, str]:
        p_str = item[0]
        name = PurePosixPath(p_str).name.lower()
        ref_pen = 1 if _REFERENCE_PATH_RE.search(p_str) else 0
        key_boost = 0 if any(k in name for k in ("start_here", "context", "readme", "requirement", "progress", "change")) else 1
        return (ref_pen, key_boost, p_str.lower())

    for path, _f in sorted(doc_items, key=_md_priority):
        try:
            text_val = _read_zip_limited(z, path, 64_000).decode("utf-8", "replace")
            if max_chars <= 16_000 and len(text_val) > 2500:
                text_val = text_val[:2500] + "\n...[truncated]..."
            add(path, text_val)
        except Exception:  # noqa: BLE001
            pass

    csv_paths = [p for p in readable if p.lower().endswith((".csv", ".tsv"))]

    def _csv_priority(p: str) -> tuple[int, str]:
        low = PurePosixPath(p).name.lower()
        score = 0 if any(k in low for k in ("summary", "result", "metric", "score", "run", "block", "calib", "eval")) else 10
        return (score, low)

    seen_headers: set[str] = set()
    added_csv = 0
    for path in sorted(csv_paths, key=_csv_priority):
        try:
            with z.open(path) as fh:
                first_line = fh.read(2048).decode("utf-8", "replace").splitlines()[0]
        except Exception:  # noqa: BLE001
            first_line = ""
        if first_line in seen_headers:
            continue
        seen_headers.add(first_line)
        summary = _summarize_csv(z, path)
        if summary and add(path, summary):
            added_csv += 1
        if added_csv >= 15:
            break

    code_paths = [p for p, f in readable.items() if f["kind"] == "code" and p.lower().endswith((".py", ".m")) and f["size"] < 200_000]
    non_ref_code = [p for p in code_paths if not _REFERENCE_PATH_RE.search(p)] or code_paths
    runtime_paths = [p for p in non_ref_code if not _HELPER_CODE_RE.search(p)] or non_ref_code
    code_lines_cap = 45 if max_chars <= 16_000 else 120
    for path in runtime_paths:
        try:
            lines = _read_zip_limited(z, path, MAX_TEXT_BYTES).decode("utf-8", "replace").splitlines()[:code_lines_cap]
        except Exception:  # noqa: BLE001
            continue
        if not add(path, f"first {len(lines)} lines:\n" + "\n".join(lines)):
            break

    if max_chars <= 16_000:
        _add_extra_docs()

    return "".join(parts)


def parse_json(text: str) -> dict:
    """The JSON object in a reply, tolerating <think> tags, code fences, or stray words."""
    t = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
    if t.startswith("```"):
        t = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", t)
    start, end = t.find("{"), t.rfind("}")
    if start == -1 or end <= start:
        raise json.JSONDecodeError("no JSON object found", t, 0)
    data = json.loads(t[start:end + 1])
    if not isinstance(data, dict):
        raise json.JSONDecodeError("the reply is not a JSON object", t, 0)
    return data


def _trim_chars(text: str, limit: int, preserve_qmark: bool = False) -> str:
    s = re.sub(r"\s+", " ", text).strip()
    if len(s) <= limit:
        return s
    if preserve_qmark and s.endswith("?") and limit > 1:
        cap = limit - 1
        cut = s[:cap]
        if " " in cut:
            cut = cut.rsplit(" ", 1)[0]
        cut = cut.rstrip(" ,;:-.")
        return (cut or s[:cap].rstrip()) + "?"
    cut = s[:limit]
    if " " in cut:
        cut = cut.rsplit(" ", 1)[0]
    cut = cut.rstrip(" ,;:-")
    return cut or s[:limit]


def enforce_rules(data: dict) -> dict:
    data["schema_version"] = "0.2"

    def walk(node):
        if isinstance(node, dict):
            if {"value", "status", "source_ref"} <= node.keys():
                node["status"] = "extracted"
                if node["value"] is None:
                    node["source_ref"] = node.get("source_ref") or None
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(data)
    meta = data.get("meta")
    if isinstance(meta, dict):
        q = meta.get("question")
        if isinstance(q, str):
            trimmed_q = _trim_chars(q, 90, preserve_qmark=True)
            meta["question"] = trimmed_q if trimmed_q else None
        hl = meta.get("headline")
        if hl is not None:
            if not isinstance(hl, dict) or not isinstance(hl.get("label"), str) or not hl["label"].strip():
                meta["headline"] = None
            else:
                hl["label"] = _trim_chars(hl["label"], 60)

    subsystems = data.get("subsystems")
    valid_sub_ids: set[str] = set()
    if isinstance(subsystems, list):
        for s in subsystems:
            if not isinstance(s, dict):
                continue
            sid = s.get("id")
            if isinstance(sid, str) and sid:
                valid_sub_ids.add(sid)
            if isinstance(s.get("name"), str):
                words = s["name"].split()
                if len(words) > 3:
                    s["name"] = " ".join(words[:3])
            if isinstance(s.get("plain"), str):
                p_words = s["plain"].split()
                if len(p_words) > 12:
                    s["plain"] = " ".join(p_words[:11]).rstrip(".,;:") + "."
            sim = s.get("sim")
            if not isinstance(sim, dict) or not sim.get("template"):
                s["sim"] = None
            else:
                sim["student_approved"] = True

    if valid_sub_ids:
        for df in (data.get("data_files") or []):
            if isinstance(df, dict) and df.get("subsystem") not in valid_sub_ids:
                df["subsystem"] = None
        results = data.get("results")
        if isinstance(results, dict):
            for m in (results.get("media") or []):
                if isinstance(m, dict) and m.get("part") not in valid_sub_ids:
                    m["part"] = None
        if isinstance(data.get("connections"), list):
            data["connections"] = [
                c for c in data["connections"]
                if isinstance(c, dict) and c.get("from") in valid_sub_ids and c.get("to") in valid_sub_ids
            ]
        for sr in (data.get("sensors") or []):
            if isinstance(sr, dict) and isinstance(sr.get("used_by"), list):
                sr["used_by"] = [u for u in sr["used_by"] if u in valid_sub_ids]

    return data


def read_secret_file(filename: str) -> str | None:
    places = [
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "unfold-extractor", filename),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), filename),
    ]
    for p in places:
        if p and os.path.isfile(p):
            with open(p, encoding="utf-8") as fh:
                t = fh.read().strip()
            if t:
                return t
    return None


def read_token_file() -> str | None:
    return read_secret_file("worker-token.txt")


def _tracked_null() -> dict:
    return {"value": None, "source_ref": None, "status": "extracted"}


_HELPER_CODE_RE = re.compile(r"(?:^|/)(?:make_|setup\.py$|__init__\.py$|.*submission.*\.py$)", re.I)

_SUBSYSTEM_RULES: list[tuple[str, str, str, str, list[str], tuple[str, ...]]] = [
    ("perception", "Perception & sensing", "Reads environment sensors and detects obstacles.", "perception", ["lidar"], ("lidar", "scan", "cam", "vision", "detect", "percept", "sensor")),
    ("localization", "State localization", "Estimates vehicle pose and map state.", "localization", ["imu"], ("localiz", "slam", "odom", "ekf", "kalman", "pose", "imu", "map")),
    ("planning", "Path planning", "Computes trajectories and driving decisions.", "planning", ["compute"], ("plan", "route", "logic", "path", "nav", "decision", "patch", "avoid", "traj")),
    ("control", "Vehicle control", "Drives speed, steering, and simulation execution.", "control", ["compute", "motor"], ("run", "ctrl", "control", "pid", "mpc", "steer", "speed", "motor", "sim", "common", "drive")),
    ("fleet_coordination", "Fleet coordination", "Coordinates tasks and multi-vehicle state.", "fleet_coordination", ["wifi"], ("fleet", "coord", "multi", "dispatch", "alloc", "sched", "actor")),
    ("communication", "Communication", "Exchanges messages across nodes.", "communication", ["wifi"], ("comm", "msg", "socket", "net", "bridge", "ros")),
    ("evaluation_analysis", "Data evaluation", "Evaluates metrics and logs experiment runs.", "other", ["compute"], ("analys", "score", "study", "summar", "eval", "metric", "io", "log")),
]


def _infer_param_unit(name: str) -> str | None:
    low = name.lower()
    if low.endswith(("_hz", "freq", "rate")):
        return "Hz"
    if low.endswith(("_mps", "speed", "vel")):
        return "m/s"
    if low.endswith(("_ms",)):
        return "ms"
    if low.endswith(("_sec", "_s", "_dt", "timeout", "horizon")):
        return "s"
    if low.endswith(("_deg", "angle")):
        return "deg"
    if low.endswith(("_m", "_dist", "_radius", "width", "length")):
        return "m"
    return None


def _parse_report_pages(z: zipfile.ZipFile, report: str | None) -> list[tuple[int, str]]:
    if not report:
        return []
    try:
        raw = _read_zip_limited(z, report, MAX_PDF_BYTES)
    except Exception:  # noqa: BLE001
        return []
    low = report.lower()
    if low.endswith(".docx"):
        txt = docx_text(raw)
        return [(1, txt)] if _is_clean_text_chunk(txt) else []
    if low.endswith(".pdf"):
        txt = pdf_text(raw, max_chars=80_000)
        if not txt:
            return []
        markers = list(re.finditer(r"\[Page (\d+)\]\n", txt))
        if not markers:
            return [(1, txt)]
        pages: list[tuple[int, str]] = []
        for idx, m in enumerate(markers):
            start = m.end()
            end = markers[idx + 1].start() if idx + 1 < len(markers) else len(txt)
            body = txt[start:end].strip()
            if body:
                pages.append((int(m.group(1)), body))
        return pages
    return []


def _pick_title(pages: list[tuple[int, str]], report: str | None) -> str:
    fallback = PurePosixPath(report).stem.replace("_", " ").replace("-", " ").strip() if report else "Engineering Project"
    if len(fallback) < 2:
        fallback = "Engineering Project"
    if pages:
        for ln in pages[0][1].splitlines()[:16]:
            s = re.sub(r"\s+", " ", ln).strip()
            if len(s) < 6 or len(s) > 110 or "|" in s:
                continue
            if re.match(r"^(?:page\s+\d+|table of contents|\d+[./-]\d+|figure\s+\d+|table\s+\d+|contents$|team and problem|member\s+\d|king abdulaziz)", s, re.I):
                continue
            if _is_clean_text_chunk(s) and len(re.findall(r"[A-Za-z]{3,}", s)) >= 2:
                return s
    return fallback


def _split_sections(pages: list[tuple[int, str]]) -> dict[str, tuple[str, int]]:
    heading_map = [
        ("abstract", re.compile(r"^(?:\d+(?:\.\d+)*\.?\s+)?(abstract|executive\s+summary|summary|overview)\b[:.\-\s]*$", re.I)),
        ("problem", re.compile(r"^(?:\d+(?:\.\d+)*\.?\s+)?(problem\s+statement|introduction|background|motivation|challenge)\b[:.\-\s]*$", re.I)),
        ("objectives", re.compile(r"^(?:\d+(?:\.\d+)*\.?\s+)?(objectives?|goals?|aims?|requirements?|design\s+requirements?)\b[:.\-\s]*$", re.I)),
        ("results", re.compile(r"^(?:\d+(?:\.\d+)*\.?\s+)?(results?|experimental\s+results?|evaluation|discussion|findings?)\b[:.\-\s]*$", re.I)),
        ("limitations", re.compile(r"^(?:\d+(?:\.\d+)*\.?\s+)?(limitations?|constraints?|known\s+issues?|shortcomings?)\b[:.\-\s]*$", re.I)),
        ("future_work", re.compile(r"^(?:\d+(?:\.\d+)*\.?\s+)?(future\s+work|recommendations?|next\s+steps|conclusions?\s*(?:&|and)\s*future\s+work)\b[:.\-\s]*$", re.I)),
    ]
    sections: dict[str, tuple[list[str], int]] = {}
    cur_key: str | None = None
    cur_page = 1
    for pno, body in pages:
        for raw_line in body.splitlines():
            line = re.sub(r"\s+", " ", raw_line).strip()
            if not line:
                continue
            matched = None
            if len(line) <= 70:
                for key, pat in heading_map:
                    if pat.match(line):
                        matched = key
                        break
                if not matched and re.match(r"^(?:\d+(?:\.\d+)*\.?\s+)?[A-Z][A-Za-z &/\-]{3,45}$", line) and not line.endswith("."):
                    cur_key = None
                    continue
            if matched:
                cur_key = matched
                cur_page = pno
                sections.setdefault(cur_key, ([], cur_page))
                continue
            if cur_key and _is_clean_text_chunk(line):
                sections[cur_key][0].append(line)
    return {k: ("\n".join(v[0]).strip(), v[1]) for k, v in sections.items() if v[0]}


def _first_clean_paragraph(pages: list[tuple[int, str]], max_chars: int = 420) -> str | None:
    paras: list[str] = []
    for _, body in pages[:4]:
        for line in body.splitlines():
            s = re.sub(r"\s+", " ", line).strip()
            if "|" in s or re.match(r"^(?:page\s+\d+|figure\s+\d+|table\s+\d+|\d+\s*$|team and problem|member\s+\d|king abdulaziz)", s, re.I):
                continue
            if len(s) >= 35 and _is_clean_text_chunk(s) and (s.endswith((".", "?", "!")) or len(s.split()) >= 7):
                paras.append(s)
            if sum(len(x) for x in paras) >= max_chars:
                break
        if len(paras) >= 2:
            break
    joined = re.sub(r"\s+", " ", " ".join(paras)).strip()
    if len(joined) > max_chars:
        cut = joined[:max_chars].rsplit(" ", 1)[0]
        joined = cut + "…"
    return joined or None


def _extract_bullets(text: str, limit: int = 6) -> list[str]:
    items: list[str] = []
    for raw in text.splitlines():
        s = re.sub(r"^(?:[-*•▪●]|\(?\d+[.)])\s*", "", raw.strip())
        s = re.sub(r"\s+", " ", s).strip()
        if 12 <= len(s) <= 220 and _is_clean_text_chunk(s):
            items.append(s)
        if len(items) >= limit:
            break
    if not items and text:
        for sent in re.split(r"(?<=[.!?])\s+", re.sub(r"\s+", " ", text)):
            s = sent.strip()
            if 15 <= len(s) <= 200 and _is_clean_text_chunk(s):
                items.append(s)
            if len(items) >= limit:
                break
    return items


def _inspect_code_subsystems(z: zipfile.ZipFile, files: list[dict]) -> tuple[list[dict], list[dict], list[str], dict[str, str]]:
    """Build AST-grounded subsystems, parameters, module connections, and software stack."""
    all_code = [f["path"] for f in files if not f.get("blocked") and f.get("kind") == "code"]
    runtime_code = [p for p in all_code if not _HELPER_CODE_RE.search(p)] or all_code
    stack_set: set[str] = set()
    code_texts: dict[str, str] = {}
    parsed_info: dict[str, dict] = {}

    for p in runtime_code:
        low = p.lower()
        if low.endswith(".py"):
            stack_set.add("python")
            try:
                src = _read_zip_limited(z, p, MAX_TEXT_BYTES).decode("utf-8", "replace")
            except Exception:  # noqa: BLE001
                src = ""
            code_texts[p] = src
            info = {"doc": "", "params": [], "imports": set()}
            if len(src) <= 250_000 and src:
                try:
                    tree = ast.parse(src)
                    doc = ast.get_docstring(tree) or ""
                    if doc:
                        info["doc"] = re.sub(r"\s+", " ", doc.splitlines()[0]).strip()[:220]
                    for node in tree.body:
                        if isinstance(node, ast.Import):
                            for alias in node.names:
                                info["imports"].add(alias.name.split(".")[0])
                        elif isinstance(node, ast.ImportFrom) and node.module:
                            info["imports"].add(node.module.split(".")[0])
                        elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                            name = node.targets[0].id
                            val_node = node.value
                            if not name.startswith("_") and isinstance(val_node, ast.Constant) and isinstance(val_node.value, (int, float)) and not isinstance(val_node.value, bool):
                                info["params"].append({
                                    "name": name,
                                    "value": float(val_node.value),
                                    "unit": _infer_param_unit(name),
                                    "source_ref": p,
                                    "status": "extracted",
                                })
                except SyntaxError:
                    pass
            if any(lib in info["imports"] for lib in ("rclpy", "rospy", "sensor_msgs", "geometry_msgs")):
                stack_set.add("ros2")
            parsed_info[p] = info
        elif low.endswith((".m", ".slx", ".mdl")):
            stack_set.add("matlab_simulink")
        elif low.endswith((".cpp", ".c", ".hpp", ".h", ".js", ".ts")):
            stack_set.add("other")

    buckets: dict[str, dict] = {}
    stem_to_sub: dict[str, str] = {}
    for p in runtime_code[:40]:
        stem = PurePosixPath(p).stem.lower()
        doc = (parsed_info.get(p) or {}).get("doc", "").lower()
        hay = f"{p.lower()} {doc}"
        chosen = ("main_system", "System Software", "Core project software pipeline.", "other", ["compute"])
        for sid, sname, splain, scat, son, keywords in _SUBSYSTEM_RULES:
            if any(k in hay for k in keywords):
                chosen = (sid, sname, splain, scat, son)
                break
        sid, sname, splain, scat, son = chosen
        if sid not in buckets:
            buckets[sid] = {
                "id": sid,
                "name": sname,
                "plain": splain,
                "on": list(son),
                "category": scat,
                "docs": [],
                "parameters": [],
                "code_files": [],
            }
        buckets[sid]["code_files"].append(p)
        if parsed_info.get(p, {}).get("doc"):
            buckets[sid]["docs"].append(parsed_info[p]["doc"])
        for prm in parsed_info.get(p, {}).get("params", []):
            if len(buckets[sid]["parameters"]) < 6 and prm["name"] not in {x["name"] for x in buckets[sid]["parameters"]}:
                buckets[sid]["parameters"].append(prm)
        stem_to_sub[stem] = sid

    if not buckets:
        buckets["main_system"] = {
            "id": "main_system",
            "name": "System Software",
            "plain": "Main project pipeline.",
            "on": [],
            "category": "other",
            "docs": [],
            "parameters": [],
            "code_files": runtime_code[:20],
        }

    subsystems: list[dict] = []
    for b in list(buckets.values())[:6]:
        desc = " ".join(b["docs"][:2]).strip()
        subsystems.append({
            "id": b["id"],
            "name": b["name"],
            "plain": b["plain"],
            "on": b["on"],
            "category": b["category"],
            "description": desc or f"Implements {b['name'].lower()} across {len(b['code_files'])} code file(s).",
            "inputs": [],
            "outputs": [],
            "method": desc or None,
            "equations": [],
            "parameters": b["parameters"],
            "rate_hz": _tracked_null(),
            "code_files": b["code_files"][:20],
            "sim": None,
        })

    valid_ids = {s["id"] for s in subsystems}
    connections: list[dict] = []
    seen_edges: set[tuple[str, str]] = set()
    for p, info in parsed_info.items():
        dst_sub = stem_to_sub.get(PurePosixPath(p).stem.lower())
        if not dst_sub or dst_sub not in valid_ids:
            continue
        for imp in sorted(info["imports"]):
            src_sub = stem_to_sub.get(imp.lower())
            if src_sub and src_sub in valid_ids and src_sub != dst_sub and (src_sub, dst_sub) not in seen_edges:
                seen_edges.add((src_sub, dst_sub))
                connections.append({"from": src_sub, "to": dst_sub, "signal": f"{imp} module data"})

    return subsystems, connections[:12], sorted(stack_set), code_texts


def _extract_sensors(pages: list[tuple[int, str]], subsystems: list[dict], full_code: str) -> list[dict]:
    sensor_specs = [
        ("lidar", re.compile(r"\blidar\b", re.I), "Range scanning and obstacle detection.", ("perception", "localization")),
        ("depth_camera", re.compile(r"\b(?:depth\s+camera|rgbd|realsense)\b", re.I), "Depth and visual environment sensing.", ("perception",)),
        ("rgb_camera", re.compile(r"\b(?:rgb\s+camera|csi\s+camera|camera)\b", re.I), "Visual lane and scene capture.", ("perception",)),
        ("imu", re.compile(r"\bimu\b|inertial\s+measurement", re.I), "Angular rate and acceleration estimation.", ("localization", "control")),
        ("wheel_encoder", re.compile(r"\b(?:wheel\s+encoder|encoders?|odometry)\b", re.I), "Wheel speed and distance measurement.", ("localization", "control")),
    ]
    sub_ids = [s["id"] for s in subsystems]
    sensors: list[dict] = []
    for stype, pat, default_purpose, pref_cats in sensor_specs:
        found_page: int | None = None
        snippet = ""
        for pno, body in pages:
            m = pat.search(body)
            if m:
                found_page = pno
                start = max(0, m.start() - 40)
                snippet = body[start:m.end() + 80]
                break
        if found_page is None and not pat.search(full_code):
            continue
        rate = _tracked_null()
        hm = re.search(r"\b(\d+(?:\.\d+)?)\s*Hz\b", snippet, re.I)
        if hm and found_page is not None:
            rate = {"value": float(hm.group(1)), "source_ref": f"p. {found_page}", "status": "extracted"}
        used = [s["id"] for s in subsystems if s["category"] in pref_cats or s["id"] in pref_cats]
        sensors.append({
            "type": stype,
            "purpose": default_purpose,
            "rate_hz": rate,
            "used_by": used or ([sub_ids[0]] if sub_ids else []),
        })
    return sensors


def _extract_metrics(pages: list[tuple[int, str]]) -> list[dict]:
    pat = re.compile(r"\b([A-Za-z][A-Za-z0-9 _/\-]{3,38}?)\s*[:=]\s*([-+]?\d+(?:\.\d+)?)\s*(%|ms|sec|s|m/s|cm|m|Hz|deg)?\b")
    skip = re.compile(r"^(?:page|figure|fig|table|section|step|team|problem|version|appendix|phase)\b", re.I)
    metrics: list[dict] = []
    seen: set[str] = set()
    for pno, body in pages:
        for m in pat.finditer(body):
            label = re.sub(r"\s+", " ", m.group(1)).strip(" -_:")
            if len(label) < 4 or skip.match(label) or not re.search(r"[A-Za-z]{3,}", label):
                continue
            val = float(m.group(2))
            if 1990 <= val <= 2035 and not m.group(3):
                continue
            key = label.lower()
            if key in seen:
                continue
            seen.add(key)
            metrics.append({
                "metric": label,
                "value": {"value": val, "source_ref": f"p. {pno}", "status": "extracted"},
                "unit": m.group(3) or None,
                "conditions": None,
            })
            if len(metrics) >= 8:
                return metrics
    return metrics


def _open_zip(zip_src: bytes | str) -> zipfile.ZipFile:
    """Open a ZIP either directly from a local file path (low RAM, no HTTP) or from in-memory bytes."""
    return zipfile.ZipFile(zip_src if isinstance(zip_src, str) else io.BytesIO(zip_src))


def local_rules_extract(zip_bytes: bytes | str, files: list[dict], report: str | None) -> tuple[dict, dict]:
    """Rich zero-AI local extractor producing schema-valid project structure from report & AST."""
    with _open_zip(zip_bytes) as z:
        return _local_rules_extract_zip(z, files, report)


def _local_rules_extract_zip(z: zipfile.ZipFile, files: list[dict], report: str | None) -> tuple[dict, dict]:
    pages = _parse_report_pages(z, report)
    full_text = "\n\n".join(body for _, body in pages)
    title = _pick_title(pages, report)
    sections = _split_sections(pages)

    short_desc = None
    if "abstract" in sections:
        txt = re.sub(r"\s+", " ", sections["abstract"][0]).strip()
        short_desc = (txt[:417].rsplit(" ", 1)[0] + "…") if len(txt) > 420 else txt
    if not short_desc:
        short_desc = _first_clean_paragraph(pages, max_chars=420)

    prob_stmt = None
    if "problem" in sections:
        txt = re.sub(r"\s+", " ", sections["problem"][0]).strip()
        prob_stmt = (txt[:697].rsplit(" ", 1)[0] + "…") if len(txt) > 700 else txt
    elif short_desc:
        prob_stmt = short_desc

    objectives = _extract_bullets(sections["objectives"][0], limit=6) if "objectives" in sections else []
    limitations = _extract_bullets(sections["limitations"][0], limit=5) if "limitations" in sections else []
    future_work = _extract_bullets(sections["future_work"][0], limit=5) if "future_work" in sections else []

    subsystems, connections, software_stack, code_texts = _inspect_code_subsystems(z, files)
    full_code = "\n".join(code_texts.values())
    combined = f"{full_text}\n{full_code}"

    # Platform & environment signals.
    has_qlabs = bool(re.search(r"\bqlabs\b|\bsimulat", combined, re.I))
    has_phys = bool(re.search(r"\bphysical\s+qcar|\breal\s+qcar|\bphysical\s+track\b", combined, re.I))
    plat_mode = "both" if (has_qlabs and has_phys) else ("qlabs_sim" if has_qlabs else ("physical_qcar2" if has_phys else None))

    veh_count = _tracked_null()
    for pno, body in pages:
        vm = re.search(r"\b([1-9]\d?)\s+(?:qcars?|vehicles?|robots?|actors?)\b", body, re.I)
        if vm:
            n_val = int(vm.group(1))
            if 1 <= n_val <= 20:
                veh_count = {"value": n_val, "source_ref": f"p. {pno}", "status": "extracted"}
                break

    has_dyn = bool(re.search(r"\bdynamic\s+obstacles?\b", full_text, re.I))
    has_stat = bool(re.search(r"\bstatic\s+obstacles?\b", full_text, re.I))
    obstacles = "both" if (has_dyn and has_stat) else ("dynamic" if has_dyn else ("static" if has_stat else None))
    map_source = "qlabs_builtin" if has_qlabs else ("physical_track" if has_phys else None)

    kw_candidates = [
        ("LiDAR", r"\blidar\b"),
        ("Autonomous Vehicle", r"\bautonomous\b"),
        ("Obstacle Avoidance", r"\bobstacle\s+avoid"),
        ("Path Planning", r"\bpath\s+plan|\broute\b"),
        ("QCar 2", r"\bqcar"),
        ("QLabs", r"\bqlabs\b"),
        ("ROS 2", r"\bros\s*2\b|\brclpy\b"),
        ("Simulation", r"\bsimulat"),
    ]
    keywords = [label for label, pat in kw_candidates if re.search(pat, combined, re.I)][:8]

    sensors = _extract_sensors(pages, subsystems, full_code)
    metrics = _extract_metrics(pages)

    # Prioritize summary/calibration/results CSVs and always satisfy schema format="csv".
    csv_candidates = [f for f in files if not f.get("blocked") and f.get("kind") == "data" and f["path"].lower().endswith(".csv")]

    def csv_rank(item: dict) -> tuple[int, str]:
        low = PurePosixPath(item["path"]).name.lower()
        score = 0
        if any(k in low for k in ("summary", "result", "metric", "score", "run", "block", "calib", "eval")):
            score -= 20
        if "frame" in low or "raw" in low:
            score += 10
        return (score, low)

    default_sub = subsystems[0]["id"]
    data_files = []
    for f in sorted(csv_candidates, key=csv_rank):
        cols = []
        try:
            with z.open(f["path"]) as fh:
                first = fh.read(2048).decode("utf-8", "replace").splitlines()[0]
                for c in [x.strip().strip('"') for x in first.split(",") if x.strip()][:6]:
                    cols.append({"name": c, "unit": _infer_param_unit(c)})
        except Exception:  # noqa: BLE001
            pass
        low_name = PurePosixPath(f["path"]).name.lower()
        sub_match = next((s["id"] for s in subsystems if s["id"].split("_")[0] in low_name), default_sub)
        data_files.append({
            "file": PurePosixPath(f["path"]).name,
            "description": None,
            "subsystem": sub_match,
            "format": "csv",
            "sample_rate_hz": _tracked_null(),
            "columns": cols,
        })
        if len(data_files) >= 10:
            break

    fig_captions: list[str] = [
        re.sub(r"\s+", " ", m.group(1)).strip()
        for m in re.finditer(r"(?im)^fig(?:ure)?\.?\s*\d+[:.\-\s]+([^\n]{6,180})", full_text)
        if _is_clean_text_chunk(m.group(1))
    ]
    media_candidates = [
        f for f in files
        if not f.get("blocked") and (f.get("kind") in ("image", "video") or f["path"].lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm", ".mov")))
    ]

    def media_rank(item: dict) -> tuple[int, str]:
        low = PurePosixPath(item["path"]).name.lower()
        score = 0
        if any(k in low for k in ("panel", "calib", "summary", "demo", "fig", "plot", "result", "overview", "g1", "g2")):
            score -= 20
        if "frame" in low or re.search(r"_\d{4,}\.", low):
            score += 20
        return (score, low)

    media = []
    for idx, f in enumerate(sorted(media_candidates, key=media_rank)):
        base = PurePosixPath(f["path"]).name
        low_base = base.lower()
        stem_caption = PurePosixPath(base).stem.replace("_", " ").replace("-", " ").strip().title()
        caption = fig_captions[idx] if idx < len(fig_captions) else stem_caption
        part = next((s["id"] for s in subsystems if s["id"].split("_")[0] in low_base), None)
        media.append({
            "file": base,
            "caption": caption or None,
            "part": part,
        })
        if len(media) >= 15:
            break

    data = {
        "schema_version": "0.2",
        "meta": {
            "title": title,
            "question": None,
            "headline": None,
            "short_description": short_desc or "Extracted locally without an LLM. Review and complete any missing details below.",
            "platform": {
                "mode": plat_mode,
                "vehicle_count": veh_count,
                "software_stack": software_stack,
            },
            "keywords": keywords,
        },
        "goal": {
            "problem_statement": prob_stmt,
            "objectives": objectives,
            "success_criteria": [],
        },
        "environment": {
            "scenario": None,
            "map_source": map_source,
            "map_file": None,
            "obstacles": obstacles,
            "other_agents": None,
        },
        "sensors": sensors,
        "subsystems": subsystems,
        "connections": connections,
        "data_files": data_files,
        "results": {
            "metrics": metrics,
            "media": media,
            "limitations": limitations,
            "future_work": future_work,
        },
    }
    meta = {"model": "local_rules", "usage": {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0}}
    return enforce_rules(data), meta


GEMINI_IMAGE_MODELS = (
    "gemini-3.1-pro-image",
    "gemini-3.1-flash-image",
    "gemini-3.1-flash-lite-image",
)
OPENAI_IMAGE_MODELS = (
    "gpt-image-1.5",
    "gpt-image-1",
)
POLLINATIONS_IMAGE_MODELS = (
    "flux",
    "gptimage",
)


def _validate_model_id(model: str) -> str:
    m = (model or "").strip()
    if not m or not _MODEL_ID_RE.match(m) or ".." in m:
        raise ValueError(f"Invalid AI model ID: {model!r}")
    return m


def _validate_base_url(url: str | None, allow_local: bool = False) -> str | None:
    raw = (url or "").strip().rstrip("/")
    if not raw:
        return None
    parsed = urlparse(raw)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if not host or parsed.username or parsed.password:
        raise ValueError("Invalid AI base URL.")
    if allow_local:
        if scheme not in ("http", "https"):
            raise ValueError("Local AI base URL must use http or https.")
        if scheme == "http" and host not in ("localhost", "127.0.0.1", "::1"):
            raise ValueError("Plain http AI base URL is only allowed for localhost.")
        return raw
    if scheme != "https":
        raise ValueError("External AI base URL must use https.")
    if host in ("localhost", "127.0.0.1", "::1") or host.endswith((".local", ".internal", ".localhost")):
        raise ValueError("External AI base URL cannot target local or internal hosts.")
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        ips = [ip]
    except ValueError:
        ips = []
        try:
            for info in socket.getaddrinfo(host, None):
                addr = info[4][0].split("%", 1)[0]
                ips.append(ipaddress.ip_address(addr))
        except socket.gaierror:
            ips = []
    for ip in ips:
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified:
            raise ValueError("External AI base URL resolved to a non-public IP address.")
    return raw


def _close_response(resp) -> None:
    close = getattr(resp, "close", None)
    if callable(close):
        close()


def _extract_http_error(resp: requests.Response) -> str:
    try:
        err = (resp.json() or {}).get("error") or {}
        if isinstance(err, dict):
            msg = str(err.get("message") or "").strip()
            if msg:
                return msg[:240]
        elif err:
            return str(err)[:240]
    except Exception:  # noqa: BLE001
        pass
    return re.sub(r"\s+", " ", (getattr(resp, "text", None) or "")).strip()[:240]


class LLMClient:
    """Unified client supporting free Gemini, local Ollama, OpenAI-compatible endpoints, local rules, or optional Anthropic."""

    def __init__(
        self,
        provider: str | None = None,
        model: str | None = None,
        api_key: str | None = None,
        base_url: str | None = None,
        use_server_key: bool = True,
        from_job: bool = False,
    ):
        self.provider = (provider or os.environ.get("UNFOLD_AI_PROVIDER") or self.detect_provider()).strip().lower()
        self.api_key = (api_key or "").strip() or None
        self.use_server_key = bool(use_server_key)
        self.from_job = bool(from_job)
        allow_local = self.provider == "ollama"
        self.base_url = _validate_base_url(base_url, allow_local=allow_local)
        self.model = self._resolve_model(model)

    @staticmethod
    def detect_provider() -> str:
        if os.environ.get("GEMINI_API_KEY") or read_secret_file("gemini-key.txt"):
            return "gemini"
        if os.environ.get("UNFOLD_AI_API_KEY") or os.environ.get("UNFOLD_AI_BASE_URL"):
            return "openai_compat"
        ollama_url = os.environ.get("UNFOLD_OLLAMA_URL", DEFAULT_OLLAMA_URL).rstrip("/")
        try:
            r = requests.get(f"{ollama_url}/api/tags", timeout=1)
            if r.ok:
                return "ollama"
        except requests.RequestException:
            pass
        if os.environ.get("ANTHROPIC_API_KEY") or read_secret_file("anthropic-key.txt"):
            try:
                import anthropic  # noqa: F401
                return "anthropic"
            except ImportError:
                pass
        return "local_rules"

    def _resolve_model(self, model_override: str | None = None) -> str:
        env_model = "" if self.from_job else (os.environ.get("UNFOLD_AI_MODEL") or "")
        override = (model_override or "").strip() or env_model.strip()
        if override:
            return _validate_model_id(override)
        if self.provider == "gemini":
            return DEFAULT_GEMINI_MODEL
        if self.provider == "ollama":
            return DEFAULT_OLLAMA_MODEL
        if self.provider == "openai_compat":
            return DEFAULT_OPENAI_MODEL
        if self.provider == "anthropic":
            return DEFAULT_ANTHROPIC_MODEL
        return "local_rules"

    @staticmethod
    def _gemini_error_detail(resp: requests.Response) -> str:
        return _extract_http_error(resp)[:200]

    def _is_tight_tpm_openai(self) -> bool:
        if self.provider != "openai_compat":
            return False
        base = (
            self.base_url
            or (os.environ.get("UNFOLD_AI_BASE_URL") if self.use_server_key else "")
            or "https://api.groq.com/openai/v1"
        ).lower()
        return "api.groq.com" in base

    @staticmethod
    def _retry_after_seconds(resp: requests.Response, default_s: float) -> float:
        raw = (resp.headers.get("Retry-After") or "").strip() if hasattr(resp, "headers") and resp.headers else ""
        if raw.isdigit():
            return max(1.0, min(30.0, float(raw)))
        return default_s

    def _gemini_call_model(
        self,
        model: str,
        key: str,
        system: str,
        g_parts: list[dict],
        max_tokens: int,
        timeout: int,
        thinking_level: str,
        on_progress=None,
    ) -> tuple[dict, dict]:
        safe_model = quote(_validate_model_id(model), safe="._-")
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{safe_model}:generateContent"
        messages = [{"role": "user", "parts": g_parts}]
        usage = {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0}
        gen_cfg: dict = {
            "responseMimeType": "application/json",
            "maxOutputTokens": max_tokens,
        }
        if model.startswith("gemini-4"):
            gen_cfg["thinkingConfig"] = {"thinkingLevel": thinking_level}
        else:
            gen_cfg["temperature"] = 0.0

        for attempt in (1, 2):
            if on_progress:
                detail = "Sending PDF & files…" if attempt == 1 else "Repairing JSON formatting…"
                on_progress("ai", f"AI reading with {model}…", 45 if attempt == 1 else 75, detail, 0)
            payload = {
                "system_instruction": {"parts": [{"text": system}]},
                "contents": messages,
                "generationConfig": gen_cfg,
            }
            r = None
            last_req_err = None
            for try_idx in range(3):
                try:
                    r = requests.post(url, headers={"x-goog-api-key": key}, json=payload, timeout=(20, timeout))
                    last_req_err = None
                except (requests.Timeout, requests.ConnectionError) as exc:
                    last_req_err = exc
                    r = None
                    log.warning("gemini request error on %s (%s), retrying...", model, type(exc).__name__)
                    if try_idx < 2:
                        if on_progress:
                            on_progress("ai", f"Waiting for {model}…", 50, "Connection timed out, retrying…", 0)
                        time.sleep(3 * (try_idx + 1))
                        continue
                    raise
                if r.status_code == 429 and try_idx < 2:
                    wait_s = self._retry_after_seconds(r, 4.0 * (2 ** try_idx))
                    log.warning("gemini %s returned HTTP 429, backing off %.1fs...", model, wait_s)
                    if on_progress:
                        on_progress("ai", f"Rate limited on {model}…", 48, f"Retrying in {int(wait_s)}s…", 0)
                    time.sleep(wait_s)
                    continue
                if r.status_code not in (500, 502, 503, 504) or try_idx == 2:
                    break
                log.warning("gemini %s returned HTTP %s, retrying...", model, r.status_code)
                if on_progress:
                    on_progress("ai", f"Waiting for {model}…", 50, f"Temporary HTTP {r.status_code}, retrying…", 0)
                time.sleep(3 * (try_idx + 1))
            if last_req_err is not None:
                raise last_req_err
            if r.status_code in (401, 403):
                raise RuntimeError("Gemini API key is invalid or unauthorized. Check GEMINI_API_KEY.")
            if r.status_code == 429:
                raise RuntimeError("Gemini free-tier rate limit reached. Try again in a minute.")
            if not r.ok:
                detail = self._gemini_error_detail(r)
                err = RuntimeError(f"Gemini {model} returned HTTP {r.status_code}" + (f" ({detail})" if detail else "."))
                err.status_code = r.status_code  # type: ignore[attr-defined]
                raise err
            body = r.json()
            um = body.get("usageMetadata") or {}
            usage["input_tokens"] += int(um.get("promptTokenCount") or 0)
            usage["output_tokens"] += int(um.get("candidatesTokenCount") or 0)
            cands = body.get("candidates") or []
            if not cands:
                block_reason = ((body.get("promptFeedback") or {}).get("blockReason") or "").strip()
                raise RuntimeError(f"Gemini returned no candidates{f' ({block_reason})' if block_reason else '.'}")
            cand_parts = (cands[0].get("content") or {}).get("parts") or []
            text = "".join(pt.get("text", "") for pt in cand_parts if isinstance(pt, dict) and not pt.get("thought"))
            if not text.strip() and cand_parts:
                finish = cands[0].get("finishReason") or "unknown"
                raise RuntimeError(f"Gemini {model} returned no JSON output (finishReason={finish}).")
            try:
                return parse_json(text), {"model": model, "usage": usage}
            except json.JSONDecodeError as e:
                if attempt == 2:
                    raise RuntimeError(f"Gemini returned invalid JSON ({e.msg}).")
                messages = messages + [
                    {"role": "model", "parts": [{"text": text}]},
                    {"role": "user", "parts": [{"text": f"Invalid JSON ({e.msg}). Reply with the complete corrected JSON object only."}]},
                ]
        raise RuntimeError("unreachable")

    def _gemini_json(
        self,
        system: str,
        parts: list[dict],
        max_tokens: int,
        on_progress=None,
        timeout: int = 300,
        thinking_level: str = "medium",
    ) -> tuple[dict, dict]:
        if self.api_key:
            key = self.api_key
        elif self.use_server_key:
            key = os.environ.get("GEMINI_API_KEY") or read_secret_file("gemini-key.txt")
        else:
            key = None
        if not key:
            raise RuntimeError("Missing GEMINI_API_KEY (or saved Gemini API key). Get a free key from Google AI Studio.")

        g_parts: list[dict] = []
        for p in parts:
            if p["type"] == "pdf":
                g_parts.append({"inline_data": {"mime_type": "application/pdf", "data": base64.standard_b64encode(p["bytes"]).decode()}})
            else:
                g_parts.append({"text": p["text"]})

        chain = [self.model] + [m for m in GEMINI_FALLBACK_MODELS if m != self.model]
        last_err: Exception | None = None
        for idx, candidate_model in enumerate(chain):
            try:
                return self._gemini_call_model(
                    candidate_model,
                    key,
                    system,
                    g_parts,
                    max_tokens,
                    timeout,
                    thinking_level,
                    on_progress=on_progress,
                )
            except (RuntimeError, requests.Timeout, requests.ConnectionError) as exc:
                last_err = exc
                status = getattr(exc, "status_code", None)
                if "invalid or unauthorized" in str(exc).lower():
                    raise
                if idx + 1 < len(chain) and (isinstance(exc, (requests.Timeout, requests.ConnectionError)) or status in (400, 404, 429, 500, 502, 503, 504) or "rate limit" in str(exc).lower() or "no json output" in str(exc).lower()):
                    log.warning("gemini %s failed (%s); falling back to %s", candidate_model, exc, chain[idx + 1])
                    continue
                raise
            except requests.RequestException as exc:
                last_err = exc
                if idx + 1 < len(chain):
                    log.warning("gemini %s request failed (%s); falling back to %s", candidate_model, exc, chain[idx + 1])
                    continue
                raise
        raise last_err or RuntimeError("Gemini extraction failed.")

    def _ollama_json(self, system: str, parts: list[dict], on_progress=None) -> tuple[dict, dict]:
        base = (self.base_url or os.environ.get("UNFOLD_OLLAMA_URL", DEFAULT_OLLAMA_URL)).rstrip("/")
        thinking = _is_thinking_model(self.model)
        report_cap = 16_000 if thinking else 5_500
        context_cap = 24_000 if thinking else 5_500
        total_cap = 40_000 if thinking else 11_500
        text_chunks = []
        for p in parts:
            if p["type"] == "pdf":
                text_chunks.append(f'<report name="{p["title"]}">\n{pdf_text(p["bytes"], max_chars=report_cap)}\n</report>')
            else:
                cap = report_cap if p["text"].lstrip().startswith("<report ") else context_cap
                text_chunks.append(p["text"][:cap])
        user_text = "\n\n".join(text_chunks)[:total_cap]
        messages = [
            {"role": "system", "content": system},
            {"role": "user", "content": user_text},
        ]
        num_ctx = int(os.environ.get("UNFOLD_OLLAMA_NUM_CTX", "16384" if thinking else "8192"))
        num_predict = int(os.environ.get("UNFOLD_OLLAMA_NUM_PREDICT", "8192" if thinking else "2048"))
        for attempt in (1, 2):
            if on_progress:
                on_progress("ai", f"AI reading with {self.model}…", 42 if attempt == 1 else 78, "Loading model & prompt…" if attempt == 1 else "Repairing JSON…", 0)
            payload = {
                "model": self.model,
                "messages": messages,
                "format": "json",
                "stream": True,
                "options": {"num_ctx": num_ctx, "num_predict": num_predict, "temperature": 0.1},
            }
            if thinking:
                payload["think"] = True

            def _read_ollama_stream(req_payload: dict) -> tuple[str, int, int, int]:
                r = requests.post(f"{base}/api/chat", json=req_payload, stream=True, timeout=(15, 300))
                try:
                    if r.status_code == 400 and req_payload.get("think") is True and "think" in (r.text or "").lower():
                        req_payload.pop("think", None)
                        r2 = requests.post(f"{base}/api/chat", json=req_payload, stream=True, timeout=(15, 300))
                        try:
                            r2.raise_for_status()
                            return _consume_ollama_lines(r2)
                        finally:
                            _close_response(r2)
                    r.raise_for_status()
                    return _consume_ollama_lines(r)
                finally:
                    _close_response(r)

            def _consume_ollama_lines(resp) -> tuple[str, int, int, int]:
                chunks: list[str] = []
                t_chars = 0
                o_chars = 0
                p_tokens = 0
                e_tokens = 0
                last_report = time.monotonic()
                for raw_line in resp.iter_lines(decode_unicode=True):
                    if not raw_line:
                        continue
                    chunk = json.loads(raw_line)
                    msg = chunk.get("message") or {}
                    think_piece = msg.get("thinking") or ""
                    if think_piece:
                        t_chars += len(think_piece)
                    piece = msg.get("content") or ""
                    if piece:
                        chunks.append(piece)
                        o_chars += len(piece)
                    if on_progress and (t_chars + o_chars) > 0 and (time.monotonic() - last_report >= 2.5):
                        last_report = time.monotonic()
                        total_ch = t_chars + o_chars
                        phase = "Reasoning step-by-step…" if t_chars > 0 and o_chars == 0 else "Writing structured fields…"
                        pct = min(84, 45 + int(total_ch / 100))
                        on_progress("ai", f"Extracting with {self.model}…", pct, phase, total_ch)
                    if chunk.get("done"):
                        p_tokens = int(chunk.get("prompt_eval_count") or 0)
                        e_tokens = int(chunk.get("eval_count") or 0)
                return "".join(chunks), t_chars, p_tokens, e_tokens

            text, thinking_chars, prompt_tokens, eval_tokens = _read_ollama_stream(payload)
            if thinking_chars > 0:
                log.info("ollama thinking: %d chars (%s)", thinking_chars, self.model)
            try:
                usage = {
                    "input_tokens": prompt_tokens,
                    "output_tokens": eval_tokens,
                    "cache_read_input_tokens": 0,
                }
                return parse_json(text), {"model": self.model, "usage": usage}
            except json.JSONDecodeError as e:
                if attempt == 2:
                    raise RuntimeError(f"Ollama returned invalid JSON ({e.msg}).")
                messages = messages + [
                    {"role": "assistant", "content": text},
                    {"role": "user", "content": f"Invalid JSON ({e.msg}). Reply with the corrected JSON object only."},
                ]
        raise RuntimeError("unreachable")

    def _openai_compat_json(self, system: str, parts: list[dict], max_tokens: int) -> tuple[dict, dict]:
        env_base = os.environ.get("UNFOLD_AI_BASE_URL") if self.use_server_key else None
        base = _validate_base_url(self.base_url or env_base or "https://api.groq.com/openai/v1", allow_local=False)
        if not base:
            raise RuntimeError("Missing OpenAI-compatible base URL.")
        if self.api_key:
            key = self.api_key
        elif self.use_server_key and not self.base_url:
            key = os.environ.get("UNFOLD_AI_API_KEY") or read_secret_file("ai-key.txt") or ""
        else:
            key = ""
        if not key and not self.use_server_key:
            raise RuntimeError("Missing API key for OpenAI-compatible provider.")
        tight = self._is_tight_tpm_openai()
        capped_tokens = min(int(max_tokens), 4096 if tight else 16384)
        text_chunks = []
        for p in parts:
            if p["type"] == "pdf":
                text_chunks.append(f'<report name="{p["title"]}">\n{pdf_text(p["bytes"], max_chars=7000 if tight else 120_000)}\n</report>')
            else:
                text_chunks.append(p["text"])
        user_text = "\n\n".join(text_chunks)
        if tight and len(user_text) > 16_000:
            user_text = user_text[:16_000] + "\n...[truncated for TPM budget]..."
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = f"Bearer {key}"
        messages = [
            {"role": "system", "content": system},
            {"role": "user", "content": user_text},
        ]
        use_json_format = True
        shrinks_left = 2
        for attempt in (1, 2):
            r = None
            last_req_err = None
            for try_idx in range(4):
                payload: dict = {"model": self.model, "messages": messages, "max_tokens": capped_tokens, "temperature": 0.1}
                if use_json_format:
                    payload["response_format"] = {"type": "json_object"}
                try:
                    r = requests.post(
                        f"{base}/chat/completions",
                        headers=headers,
                        json=payload,
                        timeout=180,
                    )
                    last_req_err = None
                except (requests.Timeout, requests.ConnectionError) as exc:
                    last_req_err = exc
                    r = None
                    if try_idx < 3:
                        time.sleep(3 * (try_idx + 1))
                        continue
                    raise
                err_msg = _extract_http_error(r) if not r.ok else ""
                err_low = err_msg.lower()
                if (r.status_code == 413 or (r.status_code == 400 and any(k in err_low for k in ("too large", "maximum context", "rate_limit_exceeded", "request entity")))) and shrinks_left > 0 and len(messages[1]["content"]) > 4000:
                    shrinks_left -= 1
                    cur_u = str(messages[1]["content"])
                    messages = [messages[0], {"role": "user", "content": cur_u[:max(4000, int(len(cur_u) * 0.55))] + "\n...[truncated]..."}]
                    continue
                if r.status_code == 400 and use_json_format and any(k in err_low for k in ("json_validate_failed", "response_format", "json_object", "failed to generate json")):
                    use_json_format = False
                    continue
                if r.status_code == 429 and try_idx < 3:
                    time.sleep(self._retry_after_seconds(r, 4.0 * (2 ** try_idx)))
                    continue
                if r.status_code not in (500, 502, 503, 504) or try_idx == 3:
                    break
                time.sleep(3 * (try_idx + 1))
            if last_req_err is not None:
                raise last_req_err
            if not r.ok:
                detail = _extract_http_error(r)
                raise RuntimeError(f"AI endpoint returned HTTP {r.status_code}" + (f" ({detail})" if detail else "."))
            body = r.json()
            msg = (body.get("choices") or [{}])[0].get("message") or {}
            text = str(msg.get("content") or "").strip()
            if not text and isinstance(msg.get("reasoning"), str) and "{" in msg["reasoning"]:
                text = msg["reasoning"]
            try:
                u = body.get("usage") or {}
                usage = {"input_tokens": int(u.get("prompt_tokens") or 0), "output_tokens": int(u.get("completion_tokens") or 0), "cache_read_input_tokens": 0}
                return parse_json(text), {"model": self.model, "usage": usage}
            except json.JSONDecodeError as e:
                if attempt == 2:
                    raise RuntimeError(f"AI endpoint returned invalid JSON ({e.msg}).")
                use_json_format = False
                messages = messages + [
                    {"role": "assistant", "content": text},
                    {"role": "user", "content": f"Invalid JSON ({e.msg}). Reply with the corrected JSON object only in content."},
                ]
        raise RuntimeError("unreachable")

    def _anthropic_json(self, system: str, parts: list[dict], max_tokens: int) -> tuple[dict, dict]:
        import anthropic  # optional legacy fallback
        if self.api_key:
            key = self.api_key
        elif self.use_server_key:
            key = os.environ.get("ANTHROPIC_API_KEY") or read_secret_file("anthropic-key.txt")
        else:
            key = None
        if not key:
            raise RuntimeError("Missing Anthropic API key.")
        capped_tokens = min(int(max_tokens), 16384)
        client = anthropic.Anthropic(max_retries=3, api_key=key)
        content = []
        for p in parts:
            if p["type"] == "pdf":
                content.append({"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": base64.standard_b64encode(p["bytes"]).decode()}, "title": p["title"]})
            else:
                content.append({"type": "text", "text": p["text"]})
        messages = [{"role": "user", "content": content}]
        for attempt in (1, 2):
            msg = client.messages.create(model=self.model, max_tokens=capped_tokens, system=system, messages=messages)
            text = "".join(b.text for b in msg.content if b.type == "text")
            try:
                u = msg.usage
                usage = {"input_tokens": getattr(u, "input_tokens", 0) or 0, "output_tokens": getattr(u, "output_tokens", 0) or 0, "cache_read_input_tokens": 0}
                return parse_json(text), {"model": msg.model, "usage": usage}
            except json.JSONDecodeError as e:
                if attempt == 2:
                    raise RuntimeError(f"Model returned invalid JSON ({e.msg}).")
                messages = messages + [{"role": "assistant", "content": text}, {"role": "user", "content": f"Invalid JSON ({e.msg}). Reply with corrected JSON only."}]
        raise RuntimeError("unreachable")

    def ask_json(
        self,
        system: str,
        parts: list[dict],
        max_tokens: int = 32768,
        on_progress=None,
        timeout: int | None = None,
        thinking_level: str = "medium",
    ) -> tuple[dict, dict]:
        if self.provider == "gemini":
            return self._gemini_json(
                system,
                parts,
                max_tokens,
                on_progress=on_progress,
                timeout=timeout or 240,
                thinking_level=thinking_level,
            )
        if self.provider == "ollama":
            return self._ollama_json(system, parts, on_progress=on_progress)
        if self.provider == "openai_compat":
            if on_progress:
                on_progress("ai", f"AI reading with {self.model}…", 45, "Waiting for endpoint response…", 0)
            return self._openai_compat_json(system, parts, max_tokens)
        if self.provider == "anthropic":
            if on_progress:
                on_progress("ai", f"AI reading with {self.model}…", 45, "Sending PDF to Claude…", 0)
            return self._anthropic_json(system, parts, max_tokens)
        raise RuntimeError(f"Unsupported provider: {self.provider}")


def build_parts(
    zip_bytes: bytes | str,
    files: list[dict],
    report: str | None,
    max_context_chars: int = MAX_CONTEXT_CHARS,
    max_report_chars: int | None = None,
) -> list[dict]:
    if not report:
        raise ValueError("No report (PDF or Word) was found in the ZIP.")
    with _open_zip(zip_bytes) as z:
        low = report.lower()
        parts: list[dict] = []
        if low.endswith(".pdf"):
            data = _read_zip_limited(z, report, MAX_PDF_BYTES)
            parts.append({"type": "pdf", "bytes": data, "title": report})
            report_note = f"The team report is the attached PDF ({report})."
        elif low.endswith(".docx"):
            data = _read_zip_limited(z, report, MAX_PDF_BYTES)
            txt = docx_text(data)
            if max_report_chars and len(txt) > int(max_report_chars):
                txt = txt[: int(max_report_chars)] + "\n...[truncated]..."
            parts.append({"type": "text", "text": f'<report name="{report}">\n{txt}\n</report>'})
            report_note = f"The team report ({report}) is given as text above (tables flattened as rows separated by |)."
        else:
            raise ValueError("The report must be a PDF or a .docx file (old .doc is not supported).")

        context = build_context(z, files, report, max_chars=max_context_chars)
        parts.append({
            "type": "text",
            "text": (
                f"{report_note}\n\nOther files in the team's ZIP (inventory first, then excerpts of the most informative small files):\n\n"
                f"{context}\n\n"
                "Fill in the Unfold project description for this project. Remember: anything not stated is null, "
                "every tracked status is \"extracted\", and source_ref points to where the value is stated."
            ),
        })
        return parts


_OLLAMA_COMPACT_TEMPLATE = """Answer with ONE valid JSON object using ONLY these top-level keys:
{
  "schema_version": "0.2",
  "meta": {
    "title": null,
    "question": null,
    "headline": null,
    "short_description": null,
    "platform": {"mode": null, "vehicle_count": {"value": null, "source_ref": null, "status": "extracted"}, "software_stack": []},
    "keywords": []
  },
  "goal": {
    "problem_statement": null,
    "objectives": [],
    "success_criteria": []
  },
  "environment": {"scenario": null, "map_source": null, "map_file": null, "obstacles": null, "other_agents": null},
  "sensors": [],
  "subsystems": [],
  "connections": [],
  "data_files": [],
  "results": {
    "metrics": [],
    "media": [],
    "limitations": [],
    "future_work": []
  }
}
Important rules:
- NEVER invent filenames or copy example text. Only use exact filenames that appear in the ZIP file inventory below; if none match, use [].
- Valid enum values (or null when unstated):
  - meta.platform.mode: "qlabs_sim", "physical_qcar2", "both", or null
  - meta.platform.software_stack items: "python", "matlab_simulink", "ros2", "other"
  - environment.map_source: "qlabs_builtin", "custom", "physical_track", "other", or null
  - environment.obstacles: "static", "dynamic", "both", "none", or null
  - sensors items: {"type": "lidar|rgb_camera|depth_camera|imu|wheel_encoder|other", "purpose": null, "rate_hz": {"value": null, "source_ref": null, "status": "extracted"}, "used_by": []}
  - subsystems items: {"id": "lowercase_id", "name": "1-3 Words", "plain": "Under 9 words.", "on": [], "category": "perception|localization|planning|control|task_allocation|fleet_coordination|communication|other", "description": null, "inputs": [{"name": "signal", "unit": null, "from": null}], "outputs": [{"name": "signal", "unit": null, "to": null}], "method": null, "equations": [], "parameters": [{"name": "param", "value": 0, "unit": null, "source_ref": null, "status": "extracted"}], "rate_hz": {"value": null, "source_ref": null, "status": "extracted"}, "code_files": [], "sim": null}
  - connections items: {"from": "sub_id", "to": "sub_id", "signal": null}
  - data_files items: {"file": "<exact file from inventory>", "description": null, "subsystem": null, "format": "csv", "sample_rate_hz": {"value": null, "source_ref": null, "status": "extracted"}, "columns": [{"name": "<exact header>", "unit": null}]}
  - results.metrics items: {"metric": "<name>", "value": {"value": 0, "source_ref": null, "status": "extracted"}, "unit": null, "conditions": null}
  - results.media items: {"file": "<exact image/video from inventory>", "caption": null, "part": null}
- subsystem "name" MUST be 1-3 words; "plain" MUST be 1 short sentence under 10 words; "id" must match ^[a-z][a-z0-9_]*$."""

_VALID_ROOT_KEYS = {"schema_version", "meta", "goal", "environment", "sensors", "subsystems", "connections", "data_files", "results"}
_VALID_CATEGORIES = {"perception", "localization", "planning", "control", "task_allocation", "fleet_coordination", "communication", "other"}
_VALID_FORMATS = {"csv", "mat", "bag", "json", "mp4", "other"}
_VALID_ON = {"chassis", "wheels", "servo", "motor", "encoder", "battery", "board", "imu", "compute", "lidar", "depth", "csi", "lights", "wifi"}
_VALID_SENSORS = {"lidar", "rgb_camera", "depth_camera", "imu", "wheel_encoder", "other"}
_VALID_MODES = {"qlabs_sim", "physical_qcar2", "both", None}
_VALID_STACKS = {"python", "matlab_simulink", "ros2", "other"}
_VALID_MAP_SOURCES = {"qlabs_builtin", "custom", "physical_track", "other", None}
_VALID_OBSTACLES = {"static", "dynamic", "both", "none", None}
_PLACEHOLDER_LITERALS = {"can software fix bent wheels?", "algorithm or null", "caption", "..."}
_PLACEHOLDER_RE = re.compile(r"^(?:limitation|future improvement|objective|metric|caption|short project title)\s*\d*$", re.I)


def _is_placeholder_text(val) -> bool:
    if not isinstance(val, str):
        return False
    text = val.strip()
    if not text:
        return True
    low = text.lower()
    return low in _PLACEHOLDER_LITERALS or bool(_PLACEHOLDER_RE.match(low))


def _build_valid_file_maps(skeleton: dict, files: list[dict] | None) -> tuple[dict[str, str], dict[str, str]]:
    """Return lowercase-to-real lookups for ZIP basenames and exact paths."""
    by_basename: dict[str, str] = {}
    by_path: dict[str, str] = {}
    if files is not None:
        for item in files:
            if item.get("blocked"):
                continue
            path = str(item.get("path") or "").strip()
            if not path:
                continue
            base = PurePosixPath(path).name
            by_basename.setdefault(path.lower(), base)
            by_basename.setdefault(base.lower(), base)
            by_path.setdefault(path.lower(), path)
            by_path.setdefault(base.lower(), path)
        return by_basename, by_path

    for df in skeleton.get("data_files") or []:
        f = str(df.get("file") or "").strip()
        if f:
            by_basename.setdefault(f.lower(), PurePosixPath(f).name)
    for m in (skeleton.get("results") or {}).get("media") or []:
        f = str(m.get("file") or "").strip()
        if f:
            by_basename.setdefault(f.lower(), PurePosixPath(f).name)
    for s in skeleton.get("subsystems") or []:
        for c in s.get("code_files") or []:
            c_str = str(c).strip()
            if c_str:
                base = PurePosixPath(c_str).name
                by_path.setdefault(c_str.lower(), c_str)
                by_path.setdefault(base.lower(), c_str)
    return by_basename, by_path


def _resolve_valid_file(raw_name, lookup: dict[str, str]) -> str | None:
    if not isinstance(raw_name, str) or not raw_name.strip():
        return None
    cleaned = raw_name.strip().replace("\\", "/")
    if cleaned.lower() in lookup:
        return lookup[cleaned.lower()]
    base = PurePosixPath(cleaned).name.lower()
    return lookup.get(base)


def _deep_merge_prefer_ai(ai_val, skel_val):
    """Merge dicts preferring non-empty AI values while guaranteeing every required skeleton key exists."""
    if isinstance(skel_val, dict):
        if not isinstance(ai_val, dict):
            return copy.deepcopy(skel_val)
        if {"value", "status", "source_ref"} <= skel_val.keys():
            val = ai_val.get("value")
            if val is None or isinstance(val, bool) or not isinstance(val, (int, float)):
                return copy.deepcopy(skel_val)
            return {
                "value": val,
                "source_ref": ai_val.get("source_ref") if isinstance(ai_val.get("source_ref"), str) else skel_val.get("source_ref"),
                "status": "extracted",
            }
        out = {}
        for k, sv in skel_val.items():
            out[k] = _deep_merge_prefer_ai(ai_val.get(k), sv)
        return out
    if isinstance(skel_val, list):
        return ai_val if isinstance(ai_val, list) and len(ai_val) > 0 else copy.deepcopy(skel_val)
    if isinstance(ai_val, dict):
        if "value" in ai_val:
            unwrapped = ai_val.get("value")
            if isinstance(unwrapped, str) and unwrapped.strip():
                return unwrapped.strip()
        return copy.deepcopy(skel_val)
    if ai_val is not None and ai_val != "":
        return ai_val
    return copy.deepcopy(skel_val)


def merge_with_skeleton(ai_data: dict, skeleton: dict, files: list[dict] | None = None) -> dict:
    """Normalize AI output against schema-valid skeleton and real ZIP files."""
    if not isinstance(ai_data, dict):
        return copy.deepcopy(skeleton)
    cleaned = {k: v for k, v in ai_data.items() if k in _VALID_ROOT_KEYS}
    valid_by_base, valid_by_path = _build_valid_file_maps(skeleton, files)

    # Rescue fields if a tiny model nested them under a hallucinated wrapper like project_description.
    if "meta" not in cleaned and isinstance(ai_data.get("project_description"), dict):
        pd = ai_data["project_description"]
        cleaned["meta"] = {
            "title": pd.get("project_name") or pd.get("title"),
            "short_description": pd.get("project_description") or pd.get("description"),
        }

    merged: dict = {
        "schema_version": "0.2",
        "meta": _deep_merge_prefer_ai(cleaned.get("meta"), skeleton["meta"]),
        "goal": _deep_merge_prefer_ai(cleaned.get("goal"), skeleton["goal"]),
        "environment": _deep_merge_prefer_ai(cleaned.get("environment"), skeleton["environment"]),
    }
    if _is_placeholder_text(merged["meta"].get("question")):
        merged["meta"]["question"] = skeleton["meta"].get("question")
    if _is_placeholder_text(merged["meta"].get("title")):
        merged["meta"]["title"] = skeleton["meta"].get("title")
    if _is_placeholder_text(merged["meta"].get("short_description")):
        merged["meta"]["short_description"] = skeleton["meta"].get("short_description")

    objectives = [o for o in (merged["goal"].get("objectives") or []) if isinstance(o, str) and not _is_placeholder_text(o)]
    merged["goal"]["objectives"] = objectives if objectives else copy.deepcopy(skeleton["goal"].get("objectives") or [])

    norm_sc: list[dict] = []
    for sc in (merged["goal"].get("success_criteria") or []):
        if isinstance(sc, str) and not _is_placeholder_text(sc):
            norm_sc.append({"metric": sc.strip(), "target": _tracked_null(), "unit": None})
        elif isinstance(sc, dict) and str(sc.get("metric") or "").strip():
            tgt = sc.get("target")
            if isinstance(tgt, (int, float)) and not isinstance(tgt, bool):
                tgt_obj = {"value": tgt, "source_ref": None, "status": "extracted"}
            else:
                tgt_obj = _deep_merge_prefer_ai(tgt, _tracked_null())
            norm_sc.append({
                "metric": str(sc["metric"]).strip(),
                "target": tgt_obj,
                "unit": sc.get("unit") if isinstance(sc.get("unit"), str) and sc.get("unit").strip() else None,
            })
    merged["goal"]["success_criteria"] = norm_sc if norm_sc else copy.deepcopy(skeleton["goal"].get("success_criteria") or [])

    plat = merged["meta"].get("platform") or {}
    if plat.get("mode") not in _VALID_MODES:
        plat["mode"] = skeleton["meta"]["platform"]["mode"]
    stack = [x for x in (plat.get("software_stack") or []) if x in _VALID_STACKS]
    plat["software_stack"] = stack if stack else copy.deepcopy(skeleton["meta"]["platform"]["software_stack"])
    if merged["environment"].get("map_source") not in _VALID_MAP_SOURCES:
        merged["environment"]["map_source"] = skeleton["environment"]["map_source"]
    if merged["environment"].get("obstacles") not in _VALID_OBSTACLES:
        merged["environment"]["obstacles"] = skeleton["environment"]["obstacles"]

    # Normalize subsystems and backfill AST details from skeleton.
    skel_subs = copy.deepcopy(skeleton.get("subsystems") or [])
    skel_by_id = {s["id"]: s for s in skel_subs}
    ai_subs = cleaned.get("subsystems")
    norm_subs: list[dict] = []
    if isinstance(ai_subs, list):
        used_ids: set[str] = set()
        for raw_s in ai_subs:
            if not isinstance(raw_s, dict) or not str(raw_s.get("name") or "").strip():
                continue
            sid = re.sub(r"[^a-z0-9_]", "_", str(raw_s.get("id") or raw_s.get("name") or "part").lower()).strip("_") or "part"
            if not sid[0].isalpha():
                sid = "p_" + sid
            if sid in used_ids:
                continue
            used_ids.add(sid)
            words = str(raw_s["name"]).strip().split()
            name = " ".join(words[:3]) if len(words) > 3 else str(raw_s["name"]).strip()
            plain = str(raw_s.get("plain") or raw_s.get("description") or f"{name} module.").strip()
            p_words = plain.split()
            if len(p_words) > 9:
                plain = " ".join(p_words[:8]).rstrip(".,;:") + "."
            cat = raw_s.get("category") if raw_s.get("category") in _VALID_CATEGORIES else "other"
            on_hw = [x for x in (raw_s.get("on") or []) if x in _VALID_ON]
            method = raw_s.get("method") if isinstance(raw_s.get("method"), str) and not _is_placeholder_text(raw_s.get("method")) else None
            raw_code = [c for c in (raw_s.get("code_files") or []) if isinstance(c, str) and c.strip()]
            if valid_by_path:
                code_files = [resolved for c in raw_code if (resolved := _resolve_valid_file(c, valid_by_path)) is not None]
            else:
                code_files = raw_code

            def _norm_io(items, dir_key: str) -> list[dict]:
                out_io: list[dict] = []
                for item in (items if isinstance(items, list) else []):
                    if isinstance(item, str):
                        n_str = item.strip()
                        if n_str:
                            out_io.append({"name": n_str, "unit": None, dir_key: None})
                    elif isinstance(item, dict):
                        n_str = str(item.get("name") or item.get("id") or "").strip()
                        if n_str:
                            out_io.append({
                                "name": n_str,
                                "unit": item.get("unit") if isinstance(item.get("unit"), str) and item.get("unit").strip() else None,
                                dir_key: item.get(dir_key) if isinstance(item.get(dir_key), str) and item.get(dir_key).strip() else None,
                            })
                return out_io

            norm_params: list[dict] = []
            for p_item in (raw_s.get("parameters") if isinstance(raw_s.get("parameters"), list) else []):
                if not isinstance(p_item, dict):
                    continue
                p_name = str(p_item.get("name") or "").strip()
                if not p_name:
                    continue
                p_val = p_item.get("value")
                has_num = p_val is not None and not isinstance(p_val, bool) and isinstance(p_val, (int, float))
                norm_params.append({
                    "name": p_name,
                    "value": p_val if has_num else None,
                    "unit": p_item.get("unit") if isinstance(p_item.get("unit"), str) and p_item.get("unit").strip() else None,
                    "source_ref": p_item.get("source_ref") if isinstance(p_item.get("source_ref"), str) and p_item.get("source_ref").strip() else None,
                    "status": "extracted",
                })

            sub_obj = {
                "id": sid,
                "name": name,
                "plain": plain,
                "on": on_hw,
                "category": cat,
                "description": raw_s.get("description") or plain,
                "inputs": _norm_io(raw_s.get("inputs"), "from"),
                "outputs": _norm_io(raw_s.get("outputs"), "to"),
                "method": method,
                "equations": [e for e in (raw_s.get("equations") or []) if isinstance(e, str) and e.strip()],
                "parameters": norm_params,
                "rate_hz": _deep_merge_prefer_ai(raw_s.get("rate_hz"), _tracked_null()),
                "code_files": code_files,
                "sim": raw_s.get("sim") if isinstance(raw_s.get("sim"), dict) else None,
            }
            if sid in skel_by_id:
                sk = skel_by_id[sid]
                if not sub_obj["code_files"]:
                    sub_obj["code_files"] = copy.deepcopy(sk.get("code_files") or [])
                if not sub_obj["parameters"]:
                    sub_obj["parameters"] = copy.deepcopy(sk.get("parameters") or [])
                if not sub_obj["on"]:
                    sub_obj["on"] = copy.deepcopy(sk.get("on") or [])
                if sub_obj["rate_hz"].get("value") is None:
                    sub_obj["rate_hz"] = copy.deepcopy(sk.get("rate_hz") or _tracked_null())
            norm_subs.append(sub_obj)

    if not norm_subs:
        merged["subsystems"] = skel_subs
    else:
        if len(norm_subs) < len(skel_subs):
            seen_sub_ids = {s["id"] for s in norm_subs}
            for sk in skel_subs:
                if sk["id"] not in seen_sub_ids:
                    norm_subs.append(sk)
                    seen_sub_ids.add(sk["id"])
        merged["subsystems"] = norm_subs
    valid_sub_ids = {s["id"] for s in merged["subsystems"]}

    # Connections referencing valid subsystems.
    ai_conns = cleaned.get("connections")
    norm_conns = [
        {"from": c["from"], "to": c["to"], "signal": c.get("signal") if isinstance(c.get("signal"), str) else None}
        for c in (ai_conns if isinstance(ai_conns, list) else [])
        if isinstance(c, dict) and c.get("from") in valid_sub_ids and c.get("to") in valid_sub_ids
    ]
    merged["connections"] = norm_conns if norm_conns else [
        c for c in skeleton["connections"] if c["from"] in valid_sub_ids and c["to"] in valid_sub_ids
    ]

    # Sensors (keep AI sensors, backfill empty used_by/rate_hz, and include AST/text-detected skeleton sensors).
    skel_sensors_by_type = {sr["type"]: sr for sr in (skeleton.get("sensors") or []) if sr.get("type") in _VALID_SENSORS}
    ai_sensors = cleaned.get("sensors")
    norm_sensors = []
    seen_sensor_types: set[str] = set()
    if isinstance(ai_sensors, list):
        for sr in ai_sensors:
            if not isinstance(sr, dict) or sr.get("type") not in _VALID_SENSORS:
                continue
            stype = sr["type"]
            used_by = [u for u in (sr.get("used_by") or []) if u in valid_sub_ids]
            rate_hz = _deep_merge_prefer_ai(sr.get("rate_hz"), _tracked_null())
            if stype in skel_sensors_by_type:
                sk_sr = skel_sensors_by_type[stype]
                if not used_by:
                    used_by = [u for u in (sk_sr.get("used_by") or []) if u in valid_sub_ids]
                if rate_hz.get("value") is None:
                    rate_hz = copy.deepcopy(sk_sr.get("rate_hz") or _tracked_null())
            seen_sensor_types.add(stype)
            norm_sensors.append({
                "type": stype,
                "purpose": sr.get("purpose") if isinstance(sr.get("purpose"), str) else None,
                "rate_hz": rate_hz,
                "used_by": used_by,
            })
    for stype, sk_sr in skel_sensors_by_type.items():
        if stype not in seen_sensor_types:
            sr_copy = copy.deepcopy(sk_sr)
            sr_copy["used_by"] = [u for u in (sr_copy.get("used_by") or []) if u in valid_sub_ids]
            norm_sensors.append(sr_copy)
    merged["sensors"] = norm_sensors if norm_sensors else copy.deepcopy(skeleton["sensors"])

    # Data files (drop hallucinated names not in ZIP, normalize to real ZIP basenames, merge skeleton CSVs).
    ai_df = cleaned.get("data_files")
    norm_df = []
    seen_df_lower: set[str] = set()
    if isinstance(ai_df, list):
        for df in ai_df:
            if not isinstance(df, dict) or not str(df.get("file") or "").strip():
                continue
            resolved = _resolve_valid_file(df.get("file"), valid_by_base)
            if not resolved:
                continue
            low_file = resolved.lower()
            if low_file in seen_df_lower:
                continue
            seen_df_lower.add(low_file)
            fmt = df.get("format") if df.get("format") in _VALID_FORMATS else "csv"
            sub = df.get("subsystem") if df.get("subsystem") in valid_sub_ids else None
            cols = [c for c in (df.get("columns") or []) if isinstance(c, dict) and str(c.get("name") or "").strip()]
            norm_df.append({
                "file": resolved,
                "description": df.get("description") if isinstance(df.get("description"), str) else None,
                "subsystem": sub,
                "format": fmt,
                "sample_rate_hz": _deep_merge_prefer_ai(df.get("sample_rate_hz"), _tracked_null()),
                "columns": cols,
            })
    for sk_df in (skeleton.get("data_files") or []):
        if len(norm_df) >= 10:
            break
        sk_name = str(sk_df.get("file") or "").strip()
        if sk_name and sk_name.lower() not in seen_df_lower:
            sk_copy = copy.deepcopy(sk_df)
            sk_copy["subsystem"] = sk_copy.get("subsystem") if sk_copy.get("subsystem") in valid_sub_ids else None
            norm_df.append(sk_copy)
            seen_df_lower.add(sk_name.lower())
    merged["data_files"] = norm_df[:10] if norm_df else [
        {**copy.deepcopy(df), "subsystem": df.get("subsystem") if df.get("subsystem") in valid_sub_ids else None}
        for df in (skeleton.get("data_files") or [])
    ]

    # Results, metrics, limitations, future_work & media (grounded against ZIP and free of placeholders).
    merged["results"] = _deep_merge_prefer_ai(cleaned.get("results"), skeleton["results"])
    clean_metrics = [
        mt for mt in (merged["results"].get("metrics") or [])
        if isinstance(mt, dict) and not _is_placeholder_text(mt.get("metric"))
    ]
    merged["results"]["metrics"] = clean_metrics if clean_metrics else copy.deepcopy(skeleton["results"].get("metrics") or [])

    clean_lims = [x for x in (merged["results"].get("limitations") or []) if isinstance(x, str) and not _is_placeholder_text(x)]
    merged["results"]["limitations"] = clean_lims if clean_lims else copy.deepcopy(skeleton["results"].get("limitations") or [])

    clean_fw = [x for x in (merged["results"].get("future_work") or []) if isinstance(x, str) and not _is_placeholder_text(x)]
    merged["results"]["future_work"] = clean_fw if clean_fw else copy.deepcopy(skeleton["results"].get("future_work") or [])

    clean_media = []
    seen_media_lower: set[str] = set()
    for m in (merged["results"].get("media") or []):
        if not isinstance(m, dict) or not str(m.get("file") or "").strip():
            continue
        resolved = _resolve_valid_file(m.get("file"), valid_by_base)
        if not resolved or resolved.lower() in seen_media_lower:
            continue
        seen_media_lower.add(resolved.lower())
        part = m.get("part") if m.get("part") in valid_sub_ids else None
        raw_cap = m.get("caption")
        caption = raw_cap if isinstance(raw_cap, str) and not _is_placeholder_text(raw_cap) else None
        clean_media.append({"file": resolved, "caption": caption, "part": part})
    merged["results"]["media"] = clean_media if clean_media else [
        {**copy.deepcopy(m), "part": m.get("part") if m.get("part") in valid_sub_ids else None}
        for m in (skeleton.get("results", {}).get("media") or [])
    ]
    return merged


def extract_project(client: LLMClient, zip_bytes: bytes | str, files: list[dict], report: str | None, schema: dict, on_progress=None) -> tuple[dict, dict]:
    if on_progress:
        on_progress("scanning", "Scanning archive, CSVs & code (AST)…", 25, f"{len(files)} files in archive", 0)
    if client.provider == "local_rules":
        return local_rules_extract(zip_bytes, files, report)
    skeleton, _ = local_rules_extract(zip_bytes, files, report)
    tight_openai = client._is_tight_tpm_openai()
    parts = build_parts(
        zip_bytes,
        files,
        report,
        max_context_chars=9_000 if tight_openai else MAX_CONTEXT_CHARS,
        max_report_chars=7_000 if tight_openai else None,
    )
    if (client.provider == "ollama" and not _is_thinking_model(client.model)) or tight_openai:
        system = SYSTEM_PROMPT + "\n\n" + _OLLAMA_COMPACT_TEMPLATE
    else:
        system = (
            SYSTEM_PROMPT
            + "\n\nAnswer with one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema "
            + "exactly; every property shown is required, use null where the report gives nothing:\n"
            + json.dumps(output_schema(schema), separators=(",", ":"))
        )
    data, meta = client.ask_json(system, parts, max_tokens=4096 if tight_openai else 65536, on_progress=on_progress)
    return enforce_rules(merge_with_skeleton(data, skeleton, files=files)), meta


CHECKLIST_PROMPT = """You read an instructor's assignment brief for a university engineering project and list \
what a submitted project must contain or achieve, as a checklist an examiner could tick.

Rules:
- Use only the brief. Never add requirements it does not state, never soften or strengthen them.
- If the brief describes several problems or tasks for different teams, keep the requirements that apply \
to every team plus those of the one problem this project addresses.
- Leave out submission logistics (deadlines, how or where to submit, file naming, page layout, fonts).
- Each item: text (one short plain line), quote (at most 200 chars), source (file name and section/page), weight (number or null).
- 5 to 25 items.
Answer with JSON only: {"items": [{"text": "...", "quote": "...", "source": "...", "weight": null}]}"""

JUDGE_PROMPT = """You check an engineering project against a fixed checklist taken from the instructor's \
brief. For every checklist item decide: "met", "partial", or "not_met".
Answer with JSON only: {"items": [{"id": 0, "verdict": "met|partial|not_met", "evidence": "...", "where": "..."}]}"""

BRIEF_NAME = re.compile(r"activity|requirement|brief|assignment|rubric|instruction|task|spec", re.I)
NOT_BRIEF = re.compile(r"report|team\s*\d|group|submission|lab_guide|guide|manual|template|readme", re.I)


def find_briefs(files: list[dict], report: str | None) -> list[str]:
    scored = []
    for f in files:
        p = f["path"]
        if f.get("blocked") or p == report or not p.lower().endswith((".pdf", ".docx")):
            continue
        name = PurePosixPath(p).name
        if not BRIEF_NAME.search(name):
            continue
        s = 40 if re.search(r"activity|assignment|brief|rubric", name, re.I) else 20
        s -= 50 if NOT_BRIEF.search(name) and not re.search(r"requirement", name, re.I) else 0
        s += 2 if p.lower().endswith(".docx") else 0
        if s > 0:
            scored.append((s, p))
    out, stems = [], set()
    for _, p in sorted(scored, key=lambda x: -x[0]):
        stem = re.sub(r"\s*\(\d+\)$", "", PurePosixPath(p).stem.lower())
        if stem in stems:
            continue
        stems.add(stem)
        out.append(p)
    return out[:2]


def doc_part(z: zipfile.ZipFile, path: str) -> dict:
    data = _read_zip_limited(z, path, MAX_PDF_BYTES)
    if path.lower().endswith(".pdf"):
        return {"type": "pdf", "bytes": data, "title": path}
    return {"type": "text", "text": f'<document name="{path}">\n{docx_text(data)}\n</document>'}


def brief_score(client: LLMClient, zip_bytes: bytes | str, files: list[dict], report: str | None, title: str) -> dict | None:
    if client.provider == "local_rules":
        return None
    if client.provider == "ollama" and os.environ.get("UNFOLD_OLLAMA_BRIEF", "0") != "1":
        return None
    briefs = find_briefs(files, report)
    if not briefs or not report:
        return None

    with _open_zip(zip_bytes) as z:
        def _ask_brief(prompt: str, q_parts: list[dict]) -> tuple[dict, dict]:
            try:
                return client.ask_json(prompt, q_parts, max_tokens=16384, timeout=120, thinking_level="low")
            except (RuntimeError, requests.RequestException) as exc:
                if client.provider == "gemini":
                    fb_model = DEFAULT_GEMINI_MODEL if client.model != DEFAULT_GEMINI_MODEL else "gemini-3.1-flash"
                    log.warning("brief check fell back to %s after %s error (%s)", fb_model, client.model, exc)
                    fallback = LLMClient(provider="gemini", model=fb_model, api_key=client.api_key, use_server_key=client.use_server_key, from_job=True)
                    return fallback.ask_json(prompt, q_parts, max_tokens=16384, timeout=120, thinking_level="low")
                raise

        parts = [doc_part(z, b) for b in briefs]
        parts.append({"type": "text", "text": f'The project being checked: report file "{PurePosixPath(report).name}", title "{title}". List the checklist from the brief above.'})
        checklist, meta = _ask_brief(CHECKLIST_PROMPT, parts)
        items = [i for i in checklist.get("items", []) if isinstance(i, dict) and str(i.get("text", "")).strip()][:25]
        if not items:
            return None
        numbered = "\n".join(f'{k}. {i["text"]}  [brief: "{i.get("quote") or ""}"]' for k, i in enumerate(items))
        brief_ctx = build_context(z, files, report, max_chars=7_000 if client._is_tight_tpm_openai() else MAX_CONTEXT_CHARS)
        v_parts = [doc_part(z, report), {"type": "text", "text": f"Other files in the project's ZIP:\n\n{brief_ctx}\n\nChecklist:\n{numbered}"}]
        verdicts, meta = _ask_brief(JUDGE_PROMPT, v_parts)
    by_id = {int(v.get("id", -1)): v for v in verdicts.get("items", []) if isinstance(v, dict)}
    out = []
    for k, i in enumerate(items):
        v = by_id.get(k, {})
        verdict = v.get("verdict") if v.get("verdict") in ("met", "partial", "not_met") else "not_met"
        w = i.get("weight")
        out.append({"text": i["text"], "source": i.get("source") or "", "weight": float(w) if isinstance(w, (int, float)) and w > 0 else None,
                    "verdict": verdict, "evidence": v.get("evidence") or "", "where": v.get("where") or ""})
    given = [o["weight"] for o in out if o["weight"]]
    for o in out:
        o["weight"] = o["weight"] or (sum(given) / len(given) if given else 1.0)
    return {"items": out, "briefs": [PurePosixPath(b).name for b in briefs], "model": meta["model"], "version": BRIEF_VERSION}


class Site:
    def __init__(self, base: str, token: str):
        self.base = base.rstrip("/")
        self.s = requests.Session()
        self.s.headers["Authorization"] = f"Bearer {token}"
        self.s.headers["User-Agent"] = "unfold-worker/0.3"

    def route(self, path: str) -> str:
        return f"{self.base}/?rest_route=/unfold/v1{path}"

    def next_job(self) -> dict | None:
        r = self.s.post(self.route("/worker/next"), timeout=30)
        if r.status_code == 204:
            return None
        r.raise_for_status()
        return r.json()

    def zip(self, job: dict) -> bytes:
        url = self.route(f"/worker/jobs/{job['project_id']}/zip")
        params = {"job": job["job_id"]}
        chunk = 16 * 1024 * 1024  # Stay under Cloud Run's 32 MiB HTTP/1.1 response limit.
        buf = bytearray()
        offset = 0
        total = None
        while total is None or offset < total:
            headers = {"Range": f"bytes={offset}-{offset + chunk - 1}"}
            r = self.s.get(url, params=params, headers=headers, timeout=600)
            try:
                r.raise_for_status()
                buf.extend(r.content)
                if len(buf) > MAX_ZIP_DOWNLOAD_BYTES:
                    raise ValueError(f"Project archive exceeds maximum download limit ({human_size(MAX_ZIP_DOWNLOAD_BYTES)}).")
                if r.status_code != 206:
                    break
                cr = r.headers.get("Content-Range", "")
                m = re.match(r"^bytes\s+(\d+)-(\d+)/(\d+)$", cr)
                if not m:
                    break
                offset = int(m.group(2)) + 1
                total = int(m.group(3))
                if total > MAX_ZIP_DOWNLOAD_BYTES:
                    raise ValueError(f"Project archive exceeds maximum download limit ({human_size(MAX_ZIP_DOWNLOAD_BYTES)}).")
                if not r.content:
                    break
            finally:
                _close_response(r)
        return bytes(buf)

    def progress(self, job: dict, stage: str, label: str, pct: int, detail: str = "", chars: int = 0) -> None:
        try:
            self.s.post(
                self.route(f"/worker/jobs/{job['project_id']}/progress"),
                json={"job_id": job["job_id"], "stage": stage, "label": label, "pct": int(pct), "detail": detail, "chars": int(chars)},
                timeout=10,
            )
        except requests.RequestException:
            pass

    def result(self, job: dict, payload: dict) -> dict:
        r = self.s.post(self.route(f"/worker/jobs/{job['project_id']}/result"), json={"job_id": job["job_id"], **payload}, timeout=120)
        r.raise_for_status()
        return r.json()


COVER_PROMPT_TEMPLATE = (
    "2D vector illustration of {description}, clean thin grey outlines, soft gradient shading, "
    "subtle white highlights, semi-flat volume effect. Vibrant colors, professional cartoonish clip-art style, "
    "isolated on a pure white background. No text, no words, no numbers, no letters."
)


def _clean_cover_phrase(text: str) -> str:
    """Strip statistical/code filler so diffusion models draw clean physical engineering objects."""
    cleaned = re.sub(r"\([^)]*\)", " ", text or "")
    cleaned = re.split(r"\bcompared with\b|\bversus\b|\bvs\.?\b|\bp\s*=", cleaned, maxsplit=1, flags=re.IGNORECASE)[0]
    cleaned = re.sub(r"\b\d+(?:\.\d+)?\s*(?:%|hz|ms|s|m/s|m|rad|deg|kb|mb)\b", " ", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\b(?:this project (?:implements|tests|studies|investigates) whether|requiring)\b", " ", cleaned, flags=re.IGNORECASE)
    return re.sub(r"\s+", " ", cleaned).strip(" ,;:-.")


def build_cover_prompt(data: dict) -> str:
    """Format a concise visual 2D vector cover illustration prompt from project data."""
    meta = data.get("meta") or {}
    title = re.sub(r"\s+", " ", str(meta.get("title") or "")).strip()[:80].rstrip(" ,;:-")
    desc = _clean_cover_phrase(str(meta.get("short_description") or ""))
    parts: list[str] = []
    for sub in data.get("subsystems") or []:
        if not isinstance(sub, dict):
            continue
        name = re.sub(r"\s+", " ", str(sub.get("name") or "")).strip()
        if not name or re.search(r"\b(study|method|evaluation|comparison|summary|report|test)\b", name, re.IGNORECASE):
            continue
        if name.lower() not in (title.lower(), *(p.lower() for p in parts)):
            parts.append(name[:40])
        if len(parts) == 3:
            break
    if title and parts:
        raw = f"{title} featuring {', '.join(parts)}"
    elif title and desc and desc.lower() != title.lower():
        raw = f"{title} - {desc}"
    else:
        raw = title or desc or "engineering autonomous robotics project"
    raw = re.sub(r"\s+", " ", raw).strip()[:160].rstrip(" ,;:-")
    return COVER_PROMPT_TEMPLATE.format(description=raw)


def generate_cover_image(client: LLMClient, data: dict) -> tuple[bytes, str, str] | None:
    """Generate a 2D vector illustration for the project card using configured AI or Pollinations fallback."""
    prompt = build_cover_prompt(data)

    if client.provider == "gemini":
        key = client.api_key if client.api_key else ((os.environ.get("GEMINI_API_KEY") or read_secret_file("gemini-key.txt")) if client.use_server_key else None)
        if key:
            candidate_models: list[str] = []
            if client.model and ("image" in client.model.lower() or "imagen" in client.model.lower()):
                candidate_models.append(client.model)
            for m in GEMINI_IMAGE_MODELS:
                if m not in candidate_models:
                    candidate_models.append(m)
            for img_model in candidate_models:
                try:
                    safe_img_model = quote(_validate_model_id(img_model), safe="._-")
                    if "imagen" in img_model.lower():
                        url = f"https://generativelanguage.googleapis.com/v1beta/models/{safe_img_model}:predict"
                        r = requests.post(
                            url,
                            headers={"x-goog-api-key": key},
                            json={"instances": [{"prompt": prompt}], "parameters": {"sampleCount": 1}},
                            timeout=60,
                        )
                        if r.ok:
                            pred = (r.json().get("predictions") or [{}])[0]
                            b64_img = pred.get("bytesBase64Encoded")
                            if b64_img:
                                return base64.standard_b64decode(b64_img), pred.get("mimeType") or "image/png", prompt
                        err_hint = re.sub(r"\s+", " ", (r.text or "")).strip()[:160]
                        log.warning("gemini imagen model %s returned HTTP %s (%s)", img_model, r.status_code, err_hint)
                        continue
                    url = f"https://generativelanguage.googleapis.com/v1beta/models/{safe_img_model}:generateContent"
                    for img_try in range(2):
                        r = requests.post(
                            url,
                            headers={"x-goog-api-key": key},
                            json={
                                "contents": [{"role": "user", "parts": [{"text": prompt}]}],
                                "generationConfig": {"responseModalities": ["IMAGE", "TEXT"]},
                            },
                            timeout=60,
                        )
                        if r.ok:
                            for pt in (((r.json().get("candidates") or [{}])[0].get("content") or {}).get("parts") or []):
                                inl = pt.get("inlineData") or {}
                                if inl.get("data"):
                                    return base64.standard_b64decode(inl["data"]), inl.get("mimeType") or "image/png", prompt
                            break
                        if r.status_code in (429, 503) and img_try == 0:
                            log.warning("gemini image model %s returned HTTP %s, retrying shortly...", img_model, r.status_code)
                            time.sleep(5)
                            continue
                        err_hint = re.sub(r"\s+", " ", (r.text or "")).strip()[:160]
                        log.warning("gemini image model %s returned HTTP %s (%s)", img_model, r.status_code, err_hint)
                        break
                except Exception:  # noqa: BLE001
                    log.debug("gemini image generation unavailable for %s", img_model, exc_info=True)

    if client.provider == "openai_compat" and client.base_url and "api.openai.com" in client.base_url.lower():
        key = client.api_key if client.api_key else ((os.environ.get("UNFOLD_AI_API_KEY") or read_secret_file("ai-key.txt")) if (client.use_server_key and not client.base_url) else None)
        if key:
            for oa_img_model in OPENAI_IMAGE_MODELS:
                try:
                    r = requests.post(
                        f"{client.base_url.rstrip('/')}/images/generations",
                        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                        json={"model": oa_img_model, "prompt": prompt, "size": "1024x1024", "response_format": "b64_json"},
                        timeout=60,
                    )
                    if r.ok:
                        b64 = ((r.json().get("data") or [{}])[0]).get("b64_json")
                        if b64:
                            return base64.standard_b64decode(b64), "image/png", prompt
                except Exception:  # noqa: BLE001
                    log.debug("openai image generation unavailable for %s", oa_img_model, exc_info=True)

    # Cloud providers default to Pollinations fallback unless disabled; offline providers remain offline unless opted in.
    fallback_flag = os.environ.get("UNFOLD_IMAGE_FALLBACK")
    if client.provider in ("local_rules", "ollama"):
        fallback_enabled = (fallback_flag == "1")
    else:
        fallback_enabled = (fallback_flag != "0")
    if fallback_enabled:
        seed = sum(ord(ch) for ch in prompt) % 100000
        for fb_model in POLLINATIONS_IMAGE_MODELS:
            try:
                url = f"https://image.pollinations.ai/prompt/{quote(prompt)}?model={quote(fb_model)}&width=1024&height=640&nologo=true&enhance=true&seed={seed}"
                for fb_try in range(2):
                    r = requests.get(url, timeout=45)
                    ct = (r.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                    if r.ok and ct.startswith("image/") and len(r.content) > 1024:
                        return r.content, ct, prompt
                    if r.status_code in (402, 429) and fb_try == 0:
                        m = re.search(r"retry after\s+(\d+)", r.text or "", re.IGNORECASE)
                        wait_s = int(m.group(1)) if m else 15
                        if wait_s <= 20:
                            time.sleep(wait_s + 1)
                            continue
                    err_hint = re.sub(r"\s+", " ", (r.text or "")).strip()[:160]
                    log.warning("pollinations cover fallback (%s) returned HTTP %s (%s)", fb_model, r.status_code, err_hint)
                    break
            except Exception:  # noqa: BLE001
                log.debug("pollinations cover fallback failed for %s", fb_model, exc_info=True)

    return None


def handle(site: Site, client: LLMClient, job: dict) -> None:
    active_client = client
    job_ai = job.get("ai")
    try:
        if isinstance(job_ai, dict) and job_ai.get("provider"):
            use_server = bool(job_ai.get("use_server_key", job_ai.get("mode") != "byok"))
            active_client = LLMClient(
                provider=job_ai.get("provider"),
                model=job_ai.get("model") or None,
                api_key=job_ai.get("api_key") or None,
                base_url=job_ai.get("base_url") or None,
                use_server_key=use_server,
                from_job=True,
            )
    except Exception as e:  # noqa: BLE001
        log.exception("invalid job AI configuration")
        try:
            site.result(job, {"error": str(e)[:400]})
        except requests.RequestException:
            log.warning("failed to report job AI config error")
        return

    log.info("job %s for project %s (provider=%s, model=%s)", job["job_id"], job["project_id"], active_client.provider, active_client.model)

    def report_progress(stage: str, label: str, pct: int, detail: str = "", chars: int = 0) -> None:
        site.progress(job, stage, label, pct, detail, chars)

    try:
        local_zip = job.get("zip_path")
        if isinstance(local_zip, str) and os.path.isfile(local_zip):
            report_progress("downloading", "Opening project ZIP…", 10, f"{len(job.get('files') or [])} files")
            zip_bytes: bytes | str = local_zip
        else:
            report_progress("downloading", "Downloading project ZIP…", 10, f"{len(job.get('files') or [])} files")
            zip_bytes = site.zip(job)
        data, meta = extract_project(active_client, zip_bytes, job["files"], job.get("report"), job["schema"], on_progress=report_progress)
    except Exception as e:  # noqa: BLE001
        log.exception("extraction failed")
        try:
            site.result(job, {"error": str(e)[:400]})
        except requests.RequestException:
            log.warning("failed to report extraction failure")
        return
    try:
        report_progress("ai", "Evaluating against assignment brief (0–100)…", 82)
        score = brief_score(active_client, zip_bytes, job["files"], job.get("report"), (data.get("meta") or {}).get("title") or "")
        if score:
            score_payload = {**score, "job_id": job["job_id"]}
            r = site.s.post(site.route(f"/worker/projects/{job['project_id']}/brief-score"), json=score_payload, timeout=60)
            r.raise_for_status()
    except Exception:  # noqa: BLE001
        log.exception("brief check failed (the project is not affected)")
    try:
        report_progress("ai", "Generating cover illustration…", 88)
        cover = generate_cover_image(active_client, data)
        if cover:
            img_bytes, mime_type, cover_prompt = cover
            r = site.s.post(
                site.route(f"/worker/projects/{job['project_id']}/cover-image"),
                json={
                    "job_id": job["job_id"],
                    "image_base64": base64.standard_b64encode(img_bytes).decode("ascii"),
                    "mime_type": mime_type,
                    "prompt": cover_prompt,
                },
                timeout=60,
            )
            r.raise_for_status()
            log.info("uploaded AI cover illustration for project %s", job["project_id"])
    except Exception:  # noqa: BLE001
        log.exception("cover illustration failed (the project is not affected)")
    try:
        report_progress("saving", "Validating schema & attaching files…", 95, f"{meta['usage']['output_tokens']} output tokens")
        res = site.result(job, {"data": data, "meta": meta})
        log.info("done: %s output tokens, %d schema problems, %d files attached",
                 meta["usage"]["output_tokens"], len(res.get("schema_errors", [])), res.get("attached", 0))
    except Exception:  # noqa: BLE001
        log.exception("failed to submit final extraction result")


def default_schema_path() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    local = os.path.join(here, "project.schema.json")
    if os.path.isfile(local):
        return local
    return os.path.abspath(os.path.join(here, "..", "..", "wp-content", "plugins", "unfold", "schema", "project.schema.json"))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", action="store_true", help="handle at most one job, then exit")
    ap.add_argument("--until-empty", action="store_true", help="handle every waiting job, then exit")
    ap.add_argument("--provider", help="gemini | ollama | openai_compat | local_rules | anthropic")
    ap.add_argument("--dry-run", metavar="ZIP", help="build the request for a local ZIP without calling any API")
    ap.add_argument("--report", help="report path inside the ZIP (dry run)")
    ap.add_argument("--schema", default=default_schema_path(), help="path to project.schema.json")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    client = LLMClient(args.provider)
    if args.dry_run:
        with open(args.dry_run, "rb") as fh:
            raw = fh.read()
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            files = []
            for info in z.infolist():
                if info.is_dir():
                    continue
                ext = PurePosixPath(info.filename).suffix.lower().lstrip(".")
                kind = "report" if ext in ("pdf", "docx", "doc") else "data" if ext in ("csv", "json", "txt", "npy", "mat") else "image" if ext in ("png", "jpg", "jpeg") else "code" if ext in ("py", "m", "md") else "other"
                files.append({"path": info.filename, "size": info.file_size, "kind": kind, "blocked": False})
        report = args.report or next((f["path"] for f in files if f["kind"] == "report"), None)
        if client.provider == "local_rules":
            data, _ = local_rules_extract(raw, files, report)
            print(json.dumps(data, indent=2, ensure_ascii=False)[:2000])
        else:
            parts = build_parts(raw, files, report)
            print(f"provider={client.provider} model={client.model} parts={len(parts)}")
        return

    site_url = os.environ.get("UNFOLD_SITE", "http://localhost:8881")
    token = os.environ.get("UNFOLD_WORKER_TOKEN") or read_token_file()
    if not token:
        sys.exit("Set UNFOLD_WORKER_TOKEN (wp-admin -> Projects -> Settings), or save it in worker-token.txt.")
    site = Site(site_url, token)
    log.info("polling %s every %ss (provider=%s, model=%s)", site_url, POLL_SECONDS, client.provider, client.model)
    while True:
        try:
            job = site.next_job()
        except Exception as e:  # noqa: BLE001
            log.warning("site unreachable: %s", e)
            job = None
        if job:
            try:
                handle(site, client, job)
            except Exception:  # noqa: BLE001
                log.exception("unexpected worker error handling job %s", job.get("job_id"))
        if args.once or (args.until_empty and not job):
            return
        if not job:
            time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
