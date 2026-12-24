#!/usr/bin/env python3
"""A stand-in for `claude -p ... --output-format stream-json --verbose`: prints a scripted session and exits.

FAKE_CLAUDE_SCRIPT is a JSON list: {"line": {...}} prints a stream-json line, {"sleep": s} waits, {"exit": n} exits, {"err": text} writes to stderr.
FAKE_CLAUDE_RESUME_SCRIPT, when set, is played instead for a run with --resume. FAKE_CLAUDE_RUNS: a file that gets one line per run.
It records its argv to FAKE_CLAUDE_ARGV (JSON) so tests can check --resume, --permission-mode and the prompt.
"""
import json
import os
import sys
import time

if p := os.environ.get("FAKE_CLAUDE_ARGV"):
    with open(p, "w") as f:
        json.dump(sys.argv[1:], f)
if p := os.environ.get("FAKE_CLAUDE_RUNS"):
    with open(p, "a") as f:
        f.write(("resume" if "--resume" in sys.argv else "fresh") + "\n")
script = os.environ.get("FAKE_CLAUDE_RESUME_SCRIPT") if "--resume" in sys.argv else None
for step in json.loads(script or os.environ.get("FAKE_CLAUDE_SCRIPT", "[]")):
    if "sleep" in step:
        time.sleep(step["sleep"])
    elif "line" in step:
        print(json.dumps(step["line"]), flush=True)
    elif "err" in step:
        print(step["err"], file=sys.stderr, flush=True)
    elif "exit" in step:
        sys.exit(step["exit"])
