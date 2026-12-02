#!/usr/bin/env python3
"""Finge o `claude -p`: registra os argumentos e imprime um stream-json com relatorio + RCs."""
import json, os, sys, time

with open(os.environ["EW_FAKE_ARGS"], "w") as f:
    json.dump(sys.argv[1:], f)
mode = os.environ.get("EW_FAKE_MODE", "ok")
print(json.dumps({"type": "system", "subtype": "init"}), flush=True)
print(json.dumps({"type": "assistant", "message": {"content": [
    {"type": "tool_use", "name": "Bash", "input": {"command": "gh pr diff 241"}}]}}), flush=True)
if mode == "slow":
    time.sleep(30)
if mode == "fail":
    print(json.dumps({"type": "result", "subtype": "error", "is_error": True, "result": "Falhou feio"}), flush=True)
    sys.exit(1)
rcs = [
    {"path": "src/a.ts", "line": 2, "side": "RIGHT", "severity": "blocker", "title": "Timeout", "body": "Falta timeout."},
    {"path": "src/a.ts", "line": 99, "side": "RIGHT", "severity": "should-fix", "title": "Fora do diff", "body": "Linha fora."},
    {"path": "../etc/passwd", "line": 1, "side": "RIGHT", "body": "caminho invalido"},
]
text = "# PR review: Timeout (#241)\n\n**Verdict:** Pedir mudancas\n\n```easywork-rcs\n" + json.dumps(rcs) + "\n```"
print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": text, "total_cost_usd": 0.42}), flush=True)
