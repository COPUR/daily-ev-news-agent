"""Stdlib HTTP API with the same contract as the Node media-pipeline router (127.0.0.1 only)."""
from __future__ import annotations
import json, os, tempfile, threading, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from .stages.dispatch import dispatch, STAGES

STAGES_ORDER = ["news","script_dialogue","reference_cleanup","tts_two_speaker","audio_qa","asset_fetch","render_9x16","human_approval","publish"]
STORE = Path(os.environ.get("MEDIA_PIPELINE_WORK", tempfile.gettempdir())) / "runs"
STORE.mkdir(parents=True, exist_ok=True)

def _put(run: dict) -> None:
    p = STORE / f"{run['id']}.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(run, ensure_ascii=False, indent=2))
    tmp.replace(p)

def _get(rid: str):
    p = STORE / f"{rid}.json"
    return json.loads(p.read_text()) if p.exists() else None

def execute(run: dict, work: Path, settings: dict, seed: str) -> None:
    previous = {}
    for name in STAGES_ORDER:
        if name == "publish":
            run["stages"].append({"name": name, "status": "skipped", "output": {"reason": "publish_disabled"}, "durationMs": 0})
            run["status"] = "awaiting_approval"
            run["outputPath"] = (previous.get("render_9x16") or {}).get("output", {}).get("output_path")
            _put(run); return
        import time; t0 = time.time()
        rec = {"name": name, "status": "running", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S")}
        run["stages"].append(rec); _put(run)
        try:
            out = dispatch(name, run_id=run["id"], work=work, settings=settings, seed=seed)
            rec["status"] = "blocked" if name == "human_approval" else "success"
            rec["output"] = out
            rec["durationMs"] = int((time.time() - t0) * 1000)
            previous[name] = rec
            _put(run)
        except Exception as exc:
            rec["status"] = "failed"; rec["error"] = str(exc); rec["durationMs"] = int((time.time() - t0) * 1000)
            run["status"] = "failed"; _put(run); return

class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        if self.path == "/media-pipeline/stages":
            return self._json(200, {"stages": STAGES_ORDER, "publishDefault": "disabled"})
        if self.path == "/media-pipeline/runs":
            runs = [_get(p.stem) for p in sorted(STORE.glob("*.json"), reverse=True)]
            return self._json(200, {"data": [r for r in runs if r]})
        if self.path.startswith("/media-pipeline/runs/"):
            run = _get(self.path.rsplit("/", 1)[-1]);
            return self._json(200 if run else 404, {"data": run} if run else {"error": "media_pipeline_run_not_found"})
        self._json(404, {"error": "not_found"})
    def do_POST(self):
        if self.path != "/media-pipeline/runs":
            return self._json(404, {"error": "not_found"})
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        seed = body.get("seed") or "tesla-fsd-eu"
        rid = "mpr_" + uuid.uuid4().hex
        work = Path(os.environ.get("MEDIA_PIPELINE_WORK", tempfile.gettempdir())) / "work" / rid
        work.mkdir(parents=True, exist_ok=True)
        run = {"id": rid, "kind": "media_shorts", "trigger": body.get("trigger") or "api", "status": "running",
               "publishEnabled": False, "stages": [], "outputPath": None, "seed": seed}
        _put(run)
        settings = {}
        try:
            from pathlib import Path as P
            # load default-ish tone so script stage has emotions
            settings = {"domains": {"editorial": {"screens": {"config": {"features": {"tone": {"emotions_selected": ["heyecan","müjde"], "facts_override_tone": True}}}}},
                                   "media": {"screens": {"voice": {"features": {"reference_cleanup": {"vocal_separator": "htdemucs", "denoise": ["deepfilternet"], "highpass_hz": 80, "transcribe": True}}}}}}}
        except Exception:
            settings = {}
        threading.Thread(target=execute, args=(run, work, settings, seed), daemon=True).start()
        self._json(202, {"data": run})
    def log_message(self, fmt, *args):
        return

def main():
    host, port = "127.0.0.1", int(os.environ.get("MEDIA_PIPELINE_PORT", "8010"))
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"media-pipeline api http://{host}:{port}", flush=True)
    httpd.serve_forever()

if __name__ == "__main__":
    main()
