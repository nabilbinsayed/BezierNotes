#!/usr/bin/env python3
"""
Reproducible end-to-end RAM benchmark for the real compiled BezierNotes binary
(`--features qa-bridge`), measuring RSS, PSS, Private_Dirty, and Swap across the
entire process tree (Rust host `inkwell-app` + `WebKitWebProcess` + `WebKitNetworkProcess`).

Usage:
  cargo build --release -p inkwell-app --features qa-bridge
  python3 tools/bench_memory.py [--bin target/release/inkwell-app] [--json out.json]
"""
import argparse
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_BIN = ROOT / "target" / "release" / "inkwell-app"
PDF_9MB = ROOT / "Higher_Math_Bangla_chapter_3.pdf"
PDF_FIXTURE = ROOT / "inkwell" / "fixtures" / "lecture.pdf"
MCP = ROOT / "tools" / "qa_mcp.py"


def find_descendants(root_pid: int) -> list[int]:
    """Return [root_pid] + all descendant PIDs via /proc."""
    children_map: dict[int, list[int]] = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f"/proc/{pid}/stat", "r") as f:
                s = f.read()
            rparen = s.rfind(")")
            fields = s[rparen + 2:].split()
            ppid = int(fields[1])
            children_map.setdefault(ppid, []).append(pid)
        except OSError:
            continue
    out = [root_pid]
    stack = [root_pid]
    while stack:
        p = stack.pop()
        for c in children_map.get(p, []):
            out.append(c)
            stack.append(c)
    return out


def read_proc_mem(pid: int) -> dict | None:
    try:
        comm = open(f"/proc/{pid}/comm").read().strip()
        smaps = open(f"/proc/{pid}/smaps_rollup").read()
    except OSError:
        return None
    vals = {}
    for line in smaps.splitlines():
        k, _, rest = line.partition(":")
        if k in ("Rss", "Pss", "Pss_Anon", "Private_Dirty", "Swap"):
            vals[k] = int(rest.strip().split()[0])  # KiB
    return {
        "pid": pid,
        "comm": comm,
        "rss_mib": round(vals.get("Rss", 0) / 1024.0, 2),
        "pss_mib": round(vals.get("Pss", 0) / 1024.0, 2),
        "priv_mib": round(vals.get("Private_Dirty", 0) / 1024.0, 2),
        "swap_mib": round(vals.get("Swap", 0) / 1024.0, 2),
        "pss_plus_swap_mib": round((vals.get("Pss", 0) + vals.get("Swap", 0)) / 1024.0, 2),
    }


def sample_tree(root_pid: int) -> dict:
    pids = find_descendants(root_pid)
    procs = [m for p in pids if (m := read_proc_mem(p)) is not None]
    by_role = {"host": 0.0, "web": 0.0, "net": 0.0, "other": 0.0}
    rss_role = {"host": 0.0, "web": 0.0, "net": 0.0, "other": 0.0}
    for m in procs:
        c = m["comm"]
        tot = m["pss_plus_swap_mib"]
        if c == "inkwell-app":
            by_role["host"] += tot
            rss_role["host"] += m["rss_mib"]
        elif "WebProces" in c:
            by_role["web"] += tot
            rss_role["web"] += m["rss_mib"]
        elif "NetworkPr" in c:
            by_role["net"] += tot
            rss_role["net"] += m["rss_mib"]
        else:
            by_role["other"] += tot
            rss_role["other"] += m["rss_mib"]
    return {
        "total_pss_swap_mib": round(sum(by_role.values()), 2),
        "total_rss_mib": round(sum(rss_role.values()), 2),
        "host_pss_swap_mib": round(by_role["host"], 2),
        "web_pss_swap_mib": round(by_role["web"], 2),
        "net_pss_swap_mib": round(by_role["net"], 2),
        "host_rss_mib": round(rss_role["host"], 2),
        "web_rss_mib": round(rss_role["web"], 2),
        "procs": procs,
    }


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


def make_stroke_points(y_offset: float, n: int = 32):
    return [
        [100 + i * 8, y_offset + ((i % 4) * 5), 0.55 + 0.15 * ((i % 3) - 1), i * 8]
        for i in range(n)
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", type=pathlib.Path, default=DEFAULT_BIN)
    parser.add_argument("--json", type=pathlib.Path, default=None)
    args = parser.parse_args()

    if not args.bin.exists():
        print(f"Missing binary: {args.bin}", file=sys.stderr)
        sys.exit(1)

    pdf_path = PDF_9MB if PDF_9MB.exists() else PDF_FIXTURE
    results = {}

    with tempfile.TemporaryDirectory(prefix="bezier_mem_bench_") as tmpdir:
        tmp = pathlib.Path(tmpdir)
        sock_path = tmp / "qa.sock"
        out_pdf = tmp / "saved.pdf"

        env = os.environ.copy()
        env["BEZIER_QA_SOCKET"] = str(sock_path)

        app_proc = subprocess.Popen(
            [str(args.bin)],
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

        msg_id = 1
        try:
            mcp_call(mcp_proc, msg_id, "initialize", {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "mem-bench", "version": "1.0"},
            })
            msg_id += 1

            deadline = time.time() + 25.0
            while time.time() < deadline:
                if app_proc.poll() is not None:
                    out = app_proc.stdout.read() if app_proc.stdout else ""
                    raise RuntimeError(f"app exited early ({app_proc.returncode}): {out}")
                if sock_path.exists():
                    try:
                        res = tool_call(mcp_proc, msg_id, "bezier_get_state")
                        msg_id += 1
                        if json.loads(res["content"][0]["text"]).get("ready"):
                            break
                    except Exception:
                        pass
                time.sleep(0.2)

            def record(stage: str, wait_s: float = 1.2):
                time.sleep(wait_s)
                snap = sample_tree(app_proc.pid)
                results[stage] = snap
                print(
                    f"  {stage:26s} | Total PSS+Swap: {snap['total_pss_swap_mib']:6.1f} MiB "
                    f"(Host: {snap['host_pss_swap_mib']:6.1f}, Web: {snap['web_pss_swap_mib']:6.1f}, Net: {snap['net_pss_swap_mib']:4.1f}) "
                    f"| Total RSS: {snap['total_rss_mib']:6.1f} MiB"
                )

            print(f"Benchmarking {args.bin} (PDF: {pdf_path.name})")
            record("1_startup_welcome", 1.5)

            # 2. Blank ruled note + 6 strokes (pen + highlighter)
            tool_call(mcp_proc, msg_id, "bezier_execute_command", {"id": "file.newWhiteboard"})
            msg_id += 1
            time.sleep(0.8)
            for k in range(5):
                tool_call(mcp_proc, msg_id, "bezier_replay_stroke", {
                    "tool": "pen",
                    "speed": 6.0,
                    "points": make_stroke_points(120 + k * 40, 28),
                })
                msg_id += 1
            record("2_blank_note_pen_only", 1.2)

            tool_call(mcp_proc, msg_id, "bezier_replay_stroke", {
                "tool": "highlighter",
                "speed": 6.0,
                "points": make_stroke_points(140, 20),
            })
            msg_id += 1
            record("3_blank_note_with_hl", 1.2)

            # 3. Open 9.2 MB real PDF
            opened = json.loads(tool_call(mcp_proc, msg_id, "bezier_open_pdf", {"path": str(pdf_path)})["content"][0]["text"])
            msg_id += 1
            n_pages = opened.get("pageCount", 1)
            record("4_open_pdf_9mb", 1.8)

            # 4. Step through up to 15 pages to populate tile/bitmap caches
            steps = min(14, max(0, n_pages - 1))
            for _ in range(steps):
                tool_call(mcp_proc, msg_id, "bezier_execute_command", {"id": "nav.nextPage"})
                msg_id += 1
                time.sleep(0.25)
            record("5_after_scroll_15p", 1.8)

            # 5. Zoom in, draw strokes, save PDF
            for _ in range(3):
                tool_call(mcp_proc, msg_id, "bezier_execute_command", {"id": "view.zoomIn"})
                msg_id += 1
                time.sleep(0.15)
            for k in range(3):
                tool_call(mcp_proc, msg_id, "bezier_replay_stroke", {
                    "tool": "pen",
                    "speed": 6.0,
                    "points": make_stroke_points(150 + k * 35, 36),
                })
                msg_id += 1
            tool_call(mcp_proc, msg_id, "bezier_save_pdf", {"out_path": str(out_pdf)})
            msg_id += 1
            record("6_zoom_ink_save", 1.8)

            # 6. Idle settle after pen-up (4s)
            record("7_idle_after_save", 4.0)

            # 7. Open second doc & close back to Welcome
            if PDF_FIXTURE.exists() and PDF_FIXTURE != pdf_path:
                tool_call(mcp_proc, msg_id, "bezier_open_pdf", {"path": str(PDF_FIXTURE)})
                msg_id += 1
                record("8_open_second_pdf", 1.5)

            # 8. Close document(s) back to Welcome to verify memory reclamation
            for _ in range(3):
                try:
                    st = json.loads(tool_call(mcp_proc, msg_id, "bezier_get_state")["content"][0]["text"])
                    msg_id += 1
                    if st.get("isWelcomeMode"):
                        break
                    tool_call(mcp_proc, msg_id, "bezier_execute_command", {"id": "file.close"})
                    msg_id += 1
                    time.sleep(0.4)
                except Exception:
                    break
            record("9_closed_to_welcome", 2.0)

            if args.json:
                args.json.write_text(json.dumps(results, indent=2))
                print(f"Saved JSON report to {args.json}")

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


if __name__ == "__main__":
    main()
