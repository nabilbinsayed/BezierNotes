"""Smoke test runner for InkWell production desktop frontend (inkwell-app).

Orchestrates modular suites under ``smoke_tests/`` with identical sequential
execution semantics by default, plus ``--list`` and ``--only`` filtering.
"""

from __future__ import annotations

import argparse
import sys

from smoke_tests import ALL_SUITES, SmokeHarness


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run InkWell frontend Playwright smoke suites."
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List available smoke test suite names and exit.",
    )
    parser.add_argument(
        "--only",
        action="append",
        default=[],
        metavar="SUITE[,SUITE...]",
        help="Run only the named suite(s), comma-separated or repeated.",
    )
    return parser.parse_args(argv)


def _resolve_suites(requested: list[str]):
    if not requested:
        return list(ALL_SUITES)
    by_name = {suite.NAME: suite for suite in ALL_SUITES}
    wanted: list[str] = []
    for raw in requested:
        for part in raw.split(","):
            name = part.strip()
            if name:
                wanted.append(name)
    unknown = [name for name in wanted if name not in by_name]
    if unknown:
        valid = ", ".join(by_name.keys())
        print(
            f"Unknown suite(s): {', '.join(unknown)}. Valid suites: {valid}",
            file=sys.stderr,
        )
        sys.exit(2)
    wanted_set = set(wanted)
    return [suite for suite in ALL_SUITES if suite.NAME in wanted_set]


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    args = _parse_args(argv if argv is not None else sys.argv[1:])
    if args.list:
        for suite in ALL_SUITES:
            print(suite.NAME)
        return 0

    selected = _resolve_suites(args.only)
    if not selected:
        print("No smoke suites selected.", file=sys.stderr)
        return 2

    with SmokeHarness() as h:
        if selected[0].NAME != ALL_SUITES[0].NAME:
            h.ensure_whiteboard_ready()
        for suite in selected:
            suite.run(h)

    print(
        f"\n{'=' * 62}\n  {sum(h.results)}/{len(h.results)} checks passed\n{'=' * 62}",
        flush=True,
    )
    return 0 if h.results and all(h.results) else 1


if __name__ == "__main__":
    sys.exit(main())
