#!/usr/bin/env python3
"""Generate an Arch AUR .SRCINFO file from a rendered beziernotes-bin PKGBUILD.

Usage: make_aur_srcinfo.py <PKGBUILD> <output-.SRCINFO>
"""
import re
import sys
from pathlib import Path


def _extract_scalar(text: str, key: str) -> str:
    m = re.search(rf'^{re.escape(key)}=(.*)$', text, flags=re.MULTILINE)
    if not m:
        raise ValueError(f"Missing {key} in PKGBUILD")
    val = m.group(1).strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
        val = val[1:-1]
    return val


def _extract_array(text: str, key: str) -> list[str]:
    m = re.search(rf'^{re.escape(key)}=\(', text, flags=re.MULTILINE)
    if not m:
        return []
    pos = m.end()
    items: list[str] = []
    n = len(text)
    while pos < n:
        while pos < n and text[pos].isspace():
            pos += 1
        if pos >= n or text[pos] == ")":
            break
        ch = text[pos]
        if ch in ("'", '"'):
            end = text.find(ch, pos + 1)
            if end == -1:
                raise ValueError(f"Unterminated quote in {key}")
            items.append(text[pos + 1 : end])
            pos = end + 1
        else:
            start = pos
            while pos < n and not text[pos].isspace() and text[pos] != ")":
                pos += 1
            items.append(text[start:pos])
    return items


def render_srcinfo(pkgbuild: str) -> str:
    pkgname = _extract_scalar(pkgbuild, "pkgname")
    pkgver = _extract_scalar(pkgbuild, "pkgver")
    pkgrel = _extract_scalar(pkgbuild, "pkgrel")
    pkgdesc = _extract_scalar(pkgbuild, "pkgdesc")
    url = _extract_scalar(pkgbuild, "url")

    lines = [
        f"pkgbase = {pkgname}",
        f"\tpkgdesc = {pkgdesc}",
        f"\tpkgver = {pkgver}",
        f"\tpkgrel = {pkgrel}",
        f"\turl = {url}",
    ]
    for arch in _extract_array(pkgbuild, "arch"):
        lines.append(f"\tarch = {arch}")
    for lic in _extract_array(pkgbuild, "license"):
        lines.append(f"\tlicense = {lic}")
    for dep in _extract_array(pkgbuild, "depends"):
        lines.append(f"\tdepends = {dep}")
    for opt in _extract_array(pkgbuild, "optdepends"):
        lines.append(f"\toptdepends = {opt}")
    for prov in _extract_array(pkgbuild, "provides"):
        lines.append(f"\tprovides = {prov}")
    for conf in _extract_array(pkgbuild, "conflicts"):
        lines.append(f"\tconflicts = {conf}")
    for opt in _extract_array(pkgbuild, "options"):
        lines.append(f"\toptions = {opt}")
    for src in _extract_array(pkgbuild, "source"):
        lines.append(f"\tsource = {src.replace('${pkgver}', pkgver)}")
    for sha in _extract_array(pkgbuild, "sha256sums"):
        lines.append(f"\tsha256sums = {sha}")
    lines.append("")
    lines.append(f"pkgname = {pkgname}")
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    if len(sys.argv) != 3:
        print("Usage: make_aur_srcinfo.py <PKGBUILD> <output-.SRCINFO>", file=sys.stderr)
        return 2
    src = Path(sys.argv[1]).read_text(encoding="utf-8")
    Path(sys.argv[2]).write_text(render_srcinfo(src), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
