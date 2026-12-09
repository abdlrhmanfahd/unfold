# Unfold Free AI Extractor Worker

Replaces the paid Claude/Anthropic API requirement with free cloud or 100% local extraction options.

## Providers (`UNFOLD_AI_PROVIDER`)

1. **`gemini` (Free Cloud — Recommended)**
   - Uses Google Gemini (`gemini-4-hydrogen` primary, with automatic fallback to `gemini-3.1-pro` / `gemini-3.1-flash` / `gemini-3.1-flash-lite`) with native PDF support.
   - Cover illustrations use `gemini-3.1-pro-image` / `gemini-3.1-flash-image` / `gemini-3.1-flash-lite-image` (with free `flux` / `gptimage` cloud fallback when needed).
   - Set `GEMINI_API_KEY` (or save your key to `%LOCALAPPDATA%\unfold-extractor\gemini-key.txt`).
2. **`ollama` (100% Free & Offline Local LLM)**
   - Install [Ollama](https://ollama.com/) on the lab PC and pull a model:
     ```powershell
     ollama pull qwen3:8b
     ```
   - Set `UNFOLD_AI_PROVIDER=ollama` (or just leave Ollama running; auto-detected when no cloud key is set). Stays offline by default (`UNFOLD_IMAGE_FALLBACK=1` opts in to cloud cover fallback).
3. **`openai_compat` (Groq Free Tier / OpenRouter `:free` / Cerebras / Mistral / OpenAI)**
   - Set `UNFOLD_AI_PROVIDER=openai_compat`, `UNFOLD_AI_BASE_URL`, `UNFOLD_AI_MODEL`, and `UNFOLD_AI_API_KEY` (supports `gpt-image-1.5` / `gpt-image-1` on OpenAI or `flux` / `gptimage` cover fallback on free cloud APIs).
4. **`local_rules` (Offline Worker Fallback)**
   - Runs automatically if no API key and no local Ollama server are present when launching the standalone worker. Extracts metadata, CSV headers, code files, and media lists deterministically.

## Install & Run

```powershell
python -m pip install -r workers/extractor/requirements.txt
python workers/extractor/unfold_worker.py
```
