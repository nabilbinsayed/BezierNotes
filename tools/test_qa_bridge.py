#!/usr/bin/env python3
"""
End-to-end QA smoke test driving the real compiled `inkwell-app` binary
(`--features qa-bridge`) over `tools/qa_mcp.py` (stdio MCP JSON-RPC).
"""
import base64
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN = ROOT / "target" / "debug" / ("inkwell-app.exe" if os.name == "nt" else "inkwell-app")
FIXTURE = ROOT / "inkwell" / "fixtures" / "lecture.pdf"
MCP = ROOT / "tools" / "qa_mcp.py"


def mcp_call(proc, msg_id: int, method: str, params: dict | None = None):
    req = {"jsonrpc": "2.0", "id": msg_id, "method": method}
    if params is not None:
        req["params"] = params
    proc.stdin.write(json.dumps(req) + "\n")
    proc.stdin.flush()
    line = proc.stdout.readline()
    if not line:
        raise RuntimeError(f"MCP EOF waiting for {method}")
    return json.loads(line)


def tool_call(proc, msg_id: int, name: str, arguments: dict | None = None):
    resp = mcp_call(proc, msg_id, "tools/call", {"name": name, "arguments": arguments or {}})
    result = resp.get("result") or {}
    if result.get("isError"):
        raise RuntimeError(f"MCP tool {name} failed: {result}")
    return result


def main():
    if not BIN.exists():
        print(f"Missing binary {BIN}; build with: cargo build -p inkwell-app --features qa-bridge", file=sys.stderr)
        sys.exit(1)

    with tempfile.TemporaryDirectory(prefix="bezier_qa_e2e_") as tmpdir:
        tmp = pathlib.Path(tmpdir)
        sock_path = tmp / "qa.sock"
        out_pdf = tmp / "qa_saved.pdf"
        out_png = tmp / "stage.png"

        env = os.environ.copy()
        env["BEZIER_QA_SOCKET"] = str(sock_path)

        app_proc = subprocess.Popen(
            [str(BIN)],
            cwd=str(ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        mcp_proc = subprocess.Popen(
            [sys.executable, str(MCP), "--socket", str(sock_path)],
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        try:
            init = mcp_call(mcp_proc, 1, "initialize", {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "qa-e2e", "version": "1.0"},
            })
            assert init["result"]["serverInfo"]["name"] == "beziernotes-qa", init

            tools = mcp_call(mcp_proc, 2, "tools/list")["result"]["tools"]
            tool_names = {t["name"] for t in tools}
            assert "bezier_capture_stage" in tool_names and "bezier_replay_stroke" in tool_names

            # Wait for the live socket and WebView initialization.
            deadline = time.time() + 25.0
            state_obj = None
            msg_id = 10
            while time.time() < deadline:
                if app_proc.poll() is not None:
                    out = app_proc.stdout.read() if app_proc.stdout else ""
                    raise RuntimeError(f"inkwell-app exited early ({app_proc.returncode}): {out}")
                if sock_path.exists():
                    try:
                        res = tool_call(mcp_proc, msg_id, "bezier_get_state")
                        msg_id += 1
                        state_obj = json.loads(res["content"][0]["text"])
                        if state_obj.get("ready"):
                            break
                    except Exception:
                        pass
                time.sleep(0.25)

            assert state_obj and state_obj.get("ready"), f"WebView never became ready: {state_obj}"
            print(f"[PASS] live WebView ready (tool={state_obj.get('activeTool')}, pages={state_obj.get('pageCount')})")

            opened = json.loads(tool_call(mcp_proc, msg_id, "bezier_open_pdf", {"path": str(FIXTURE)})["content"][0]["text"])
            msg_id += 1
            assert opened["opened"] is True and opened["pageCount"] >= 1, opened
            print(f"[PASS] opened {FIXTURE.name} in live PDFium/WebKitGTK ({opened['pageCount']} page(s))")

            exec_pen = json.loads(tool_call(mcp_proc, msg_id, "bezier_execute_command", {"id": "tool.pen"})["content"][0]["text"])
            msg_id += 1
            assert exec_pen["executed"] == "tool.pen"

            drawn = json.loads(tool_call(mcp_proc, msg_id, "bezier_replay_stroke", {
                "tool": "pen",
                "speed": 4.0,
                "points": [
                    [80, 120, 0.45, 0],
                    [160, 160, 0.72, 16],
                    [260, 210, 0.80, 32],
                    [340, 240, 0.55, 48],
                ],
            })["content"][0]["text"])
            msg_id += 1
            assert drawn["strokeCount"] >= 1, drawn
            print(f"[PASS] replayed stylus stroke (strokeCount={drawn['strokeCount']})")

            cap = tool_call(mcp_proc, msg_id, "bezier_capture_stage", {"save_path": str(out_png)})
            msg_id += 1
            img_block = cap["content"][0]
            assert img_block["type"] == "image" and img_block["mimeType"] == "image/png"
            png_bytes = base64.b64decode(img_block["data"])
            assert png_bytes.startswith(b"\x89PNG\r\n\x1a\n") and len(png_bytes) > 1500
            assert out_png.exists()
            print(f"[PASS] captured live stage PNG ({len(png_bytes)} bytes)")

            saved = json.loads(tool_call(mcp_proc, msg_id, "bezier_save_pdf", {"out_path": str(out_pdf)})["content"][0]["text"])
            msg_id += 1
            assert pathlib.Path(saved["savedPath"]) == out_pdf and out_pdf.exists()
            saved_bytes = out_pdf.read_bytes()
            assert saved_bytes.startswith(FIXTURE.read_bytes()), "prefix-preserving save invariant failed"
            print(f"[PASS] saved incremental PDF ({len(saved_bytes)} bytes, preserves base prefix)")

            logs = json.loads(tool_call(mcp_proc, msg_id, "bezier_get_logs")["content"][0]["text"])
            msg_id += 1
            bad_logs = [l for l in logs.get("logs", []) if l.get("level") in ("[FATAL]", "[REJECTION]")]
            assert not bad_logs, f"Unexpected fatal/rejection JS logs: {bad_logs}"
            print(f"[PASS] log hygiene check (0 fatal/rejection logs)")

        finally:
            mcp_proc.terminate()
            try:
                mcp_proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                mcp_proc.kill()
            app_proc.terminate()
            try:
                app_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                app_proc.kill()

    print("LIVE QA-BRIDGE + MCP E2E PASSED")


if __name__ == "__main__":
    main()
