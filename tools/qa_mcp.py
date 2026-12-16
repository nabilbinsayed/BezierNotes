#!/usr/bin/env python3
"""
Thin MCP stdio adapter for BezierNotes' feature-gated live QA bridge (`--features qa-bridge`).

Connects via Unix domain socket (or host:port on non-Unix) specified by `BEZIER_QA_SOCKET`
or `--socket` and exposes live app controls & stage screenshots to MCP-compatible agents.
"""
import argparse
import base64
import json
import os
import pathlib
import socket
import sys

PROTOCOL_VERSION = "2024-11-05"

TOOLS = [
    {
        "name": "bezier_ping",
        "description": "Verify the live BezierNotes QA socket is reachable and return its PID.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "bezier_get_state",
        "description": "Inspect live app state: ready flag, open path, page count, active tool, layers, stroke/shape/note counts, zoom, and console error counts.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "bezier_list_commands",
        "description": "List all registered BezierNotes CommandRegistry IDs, titles, and shortcuts.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "bezier_execute_command",
        "description": "Execute any registered CommandRegistry action by ID (e.g. 'tool.pen', 'view.toggleSplit').",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "Command ID"}},
            "required": ["id"],
        },
    },
    {
        "name": "bezier_open_pdf",
        "description": "Open a local PDF file path directly in the live desktop app without blocking on a native file dialog.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Absolute or workspace-relative PDF path"},
                "skip_dirty_check": {"type": "boolean", "default": True},
            },
            "required": ["path"],
        },
    },
    {
        "name": "bezier_save_pdf",
        "description": "Save the live document (or Save As to out_path) as a standard incremental PDF.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "out_path": {"type": "string", "description": "Optional target .pdf path"},
            },
        },
    },
    {
        "name": "bezier_replay_stroke",
        "description": "Replay realistic stylus pointer events through pointer-router.js onto the active canvas.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "points": {
                    "type": "array",
                    "description": "Array of [x, y, pressure, t_ms] samples",
                    "items": {"type": "array", "items": {"type": "number"}},
                },
                "tool": {"type": "string", "description": "Optional tool name before drawing (e.g. 'pen', 'highlighter')"},
                "speed": {"type": "number", "default": 2.0},
            },
            "required": ["points"],
        },
    },
    {
        "name": "bezier_dom_action",
        "description": "Click or inspect a DOM element inside the live WebView by CSS selector.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["click", "query", "click_at"], "default": "query"},
                "selector": {"type": "string"},
                "x": {"type": "number"},
                "y": {"type": "number"},
            },
            "required": ["selector"],
        },
    },
    {
        "name": "bezier_capture_stage",
        "description": "Composite the live stage (#tiles + #dry + #wet) to a PNG image and return it for visual inspection.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "save_path": {"type": "string", "description": "Optional path to also write the PNG on disk"},
            },
        },
    },
    {
        "name": "bezier_get_logs",
        "description": "Return recent buffered console errors/warnings from the live WebView.",
        "inputSchema": {
            "type": "object",
            "properties": {"limit": {"type": "integer", "default": 50}},
        },
    },
]

TOOL_TO_METHOD = {
    "bezier_ping": "ping",
    "bezier_get_state": "get_state",
    "bezier_list_commands": "list_commands",
    "bezier_execute_command": "execute_command",
    "bezier_open_pdf": "open_pdf",
    "bezier_save_pdf": "save_pdf",
    "bezier_replay_stroke": "replay_stroke",
    "bezier_dom_action": "dom_action",
    "bezier_capture_stage": "capture_stage",
    "bezier_get_logs": "get_logs",
}


def bridge_call(endpoint: str, method: str, params: dict, token: str | None = None, timeout: float = 35.0):
    payload = {"id": 1, "method": method, "params": params}
    if token:
        payload["token"] = token
    raw = (json.dumps(payload) + "\n").encode("utf-8")

    if os.name != "nt" and (endpoint.startswith("/") or "/" in endpoint or not ":" in endpoint):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect(endpoint)
    else:
        host, port_s = endpoint.rsplit(":", 1)
        sock = socket.create_connection((host, int(port_s)), timeout=timeout)

    try:
        sock.sendall(raw)
        chunks = []
        while True:
            b = sock.recv(65536)
            if not b:
                break
            chunks.append(b)
            if b"\n" in b:
                break
        line = b"".join(chunks).decode("utf-8").splitlines()[0]
        return json.loads(line)
    finally:
        sock.close()


def send_rpc(obj: dict):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def handle_mcp_message(msg: dict, endpoint: str, token: str | None):
    rpc_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "initialize":
        send_rpc({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "beziernotes-qa", "version": "0.5.0"},
            },
        })
        return

    if method in ("notifications/initialized", "initialized"):
        return

    if method == "ping":
        send_rpc({"jsonrpc": "2.0", "id": rpc_id, "result": {}})
        return

    if method == "tools/list":
        send_rpc({"jsonrpc": "2.0", "id": rpc_id, "result": {"tools": TOOLS}})
        return

    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        bridge_method = TOOL_TO_METHOD.get(name)
        if not bridge_method:
            send_rpc({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {"isError": True, "content": [{"type": "text", "text": f"Unknown tool: {name}"}]},
            })
            return
        try:
            resp = bridge_call(endpoint, bridge_method, args, token=token)
        except Exception as exc:
            send_rpc({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {"isError": True, "content": [{"type": "text", "text": f"QA bridge connection failed: {exc}"}]},
            })
            return

        if not resp.get("ok"):
            send_rpc({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {"isError": True, "content": [{"type": "text", "text": str(resp.get("error", "unknown error"))}]},
            })
            return

        res = resp.get("result")
        if name == "bezier_capture_stage" and isinstance(res, dict) and "png_base64" in res:
            b64 = res["png_base64"]
            save_path = args.get("save_path")
            if save_path:
                p = pathlib.Path(save_path)
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(base64.b64decode(b64))
            meta = {"width": res.get("width"), "height": res.get("height"), "save_path": save_path}
            send_rpc({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "content": [
                        {"type": "image", "data": b64, "mimeType": "image/png"},
                        {"type": "text", "text": json.dumps(meta)},
                    ]
                },
            })
            return

        send_rpc({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {"content": [{"type": "text", "text": json.dumps(res)}]},
        })
        return

    if rpc_id is not None:
        send_rpc({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        })


def main():
    ap = argparse.ArgumentParser(description="BezierNotes QA MCP stdio server")
    ap.add_argument("--socket", default=os.environ.get("BEZIER_QA_SOCKET", "/tmp/bezier-qa.sock"))
    ap.add_argument("--token", default=os.environ.get("BEZIER_QA_TOKEN"))
    args = ap.parse_args()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError as exc:
            send_rpc({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}})
            continue
        handle_mcp_message(msg, args.socket, args.token)


if __name__ == "__main__":
    main()
