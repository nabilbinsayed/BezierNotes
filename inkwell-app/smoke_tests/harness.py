"""Shared Playwright test harness for modular InkWell smoke suites."""

from __future__ import annotations

import pathlib
import shutil
from typing import Callable

from playwright.sync_api import Browser, BrowserContext, Page, Playwright, sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
APP_URL = (ROOT / "src" / "index.html").as_uri()

TAURI_INIT_SCRIPT = """
    window.__inkwell_stub = {
      render_tile: async (args) => {
        const rect = (args && args.rect) || [0, 0, 256, 256];
        const px = (args && args.px) || 256;
        const rw = Math.max(1.0, rect[2] - rect[0]);
        const rh = Math.max(1.0, rect[3] - rect[1]);
        const baseSpan = (rw <= 512.0 && rh <= 512.0) ? 512.0 : Math.max(rw, rh);
        const scale = px / baseSpan;
        const tileW = Math.round(rw * scale) || 1;
        const tileH = Math.round(rh * scale) || 1;
        const buf = new Array(tileW * tileH * 4);
        for (let y = 0; y < tileH; y++) {
          for (let x = 0; x < tileW; x++) {
            const idx = (y * tileW + x) * 4;
            const isText = (y % 32 < 4) && (x % 24 < 16);
            const val = isText ? 32 : 255;
            buf[idx] = val;
            buf[idx + 1] = val;
            buf[idx + 2] = val;
            buf[idx + 3] = 255;
          }
        }
        return buf;
      },
      get_page_text_data: async (args) => ({
        page_index: (args && args.pageIndex !== undefined) ? args.pageIndex : 0,
        text: 'Hello InkWell\\nSecond Line of PDF Text',
        lines: [
          {
            line_index: 0,
            rect: [50, 50, 200, 70],
            text: 'Hello InkWell',
            chars: [
              { c: 'H', char_index: 0, line_index: 0, rect: [50, 50, 62, 70] },
              { c: 'e', char_index: 1, line_index: 0, rect: [62, 50, 74, 70] },
              { c: 'l', char_index: 2, line_index: 0, rect: [74, 50, 80, 70] },
              { c: 'l', char_index: 3, line_index: 0, rect: [80, 50, 86, 70] },
              { c: 'o', char_index: 4, line_index: 0, rect: [86, 50, 98, 70] },
              { c: ' ', char_index: 5, line_index: 0, rect: [98, 50, 104, 70] },
              { c: 'I', char_index: 6, line_index: 0, rect: [104, 50, 110, 70] },
              { c: 'n', char_index: 7, line_index: 0, rect: [110, 50, 122, 70] },
              { c: 'k', char_index: 8, line_index: 0, rect: [122, 50, 134, 70] },
              { c: 'W', char_index: 9, line_index: 0, rect: [134, 50, 150, 70] },
              { c: 'e', char_index: 10, line_index: 0, rect: [150, 50, 162, 70] },
              { c: 'l', char_index: 11, line_index: 0, rect: [162, 50, 168, 70] },
              { c: 'l', char_index: 12, line_index: 0, rect: [168, 50, 174, 70] }
            ]
          },
          {
            line_index: 1,
            rect: [50, 80, 250, 100],
            text: 'Second Line of PDF Text',
            chars: [
              { c: 'S', char_index: 14, line_index: 1, rect: [50, 80, 62, 100] },
              { c: 'e', char_index: 15, line_index: 1, rect: [62, 80, 74, 100] },
              { c: 'c', char_index: 16, line_index: 1, rect: [74, 80, 86, 100] },
              { c: 'o', char_index: 17, line_index: 1, rect: [86, 80, 98, 100] },
              { c: 'n', char_index: 18, line_index: 1, rect: [98, 80, 110, 100] },
              { c: 'd', char_index: 19, line_index: 1, rect: [110, 80, 122, 100] }
            ]
          }
        ],
        chars: [
          { c: 'H', char_index: 0, line_index: 0, rect: [50, 50, 62, 70] },
          { c: 'e', char_index: 1, line_index: 0, rect: [62, 50, 74, 70] },
          { c: 'l', char_index: 2, line_index: 0, rect: [74, 50, 80, 70] },
          { c: 'l', char_index: 3, line_index: 0, rect: [80, 50, 86, 70] },
          { c: 'o', char_index: 4, line_index: 0, rect: [86, 50, 98, 70] },
          { c: ' ', char_index: 5, line_index: 0, rect: [98, 50, 104, 70] },
          { c: 'I', char_index: 6, line_index: 0, rect: [104, 50, 110, 70] },
          { c: 'n', char_index: 7, line_index: 0, rect: [110, 50, 122, 70] },
          { c: 'k', char_index: 8, line_index: 0, rect: [122, 50, 134, 70] },
          { c: 'W', char_index: 9, line_index: 0, rect: [134, 50, 150, 70] },
          { c: 'e', char_index: 10, line_index: 0, rect: [150, 50, 162, 70] },
          { c: 'l', char_index: 11, line_index: 0, rect: [162, 50, 168, 70] },
          { c: 'l', char_index: 12, line_index: 0, rect: [168, 50, 174, 70] },
          { c: 'S', char_index: 14, line_index: 1, rect: [50, 80, 62, 100] },
          { c: 'e', char_index: 15, line_index: 1, rect: [62, 80, 74, 100] },
          { c: 'c', char_index: 16, line_index: 1, rect: [74, 80, 86, 100] },
          { c: 'o', char_index: 17, line_index: 1, rect: [86, 80, 98, 100] },
          { c: 'n', char_index: 18, line_index: 1, rect: [98, 80, 110, 100] },
          { c: 'd', char_index: 19, line_index: 1, rect: [110, 80, 122, 100] }
        ],
        spans: []
      }),
      commit_stroke: async (args) => (args && args.clientId) ? String(args.clientId) : 's_stub_123',
      delete_stroke: async (args) => true,
      open_pdf: async (args) => ({
        page_infos: [
          { page_index: 0, width_pt: 595.0, height_pt: 842.0 },
          { page_index: 1, width_pt: 595.0, height_pt: 842.0 }
        ],
        outline: []
      }),
      create_blank_document: async (args) => ({
        page_infos: [
          { page_index: 0, width_pt: 595.0, height_pt: 842.0 },
          { page_index: 1, width_pt: 595.0, height_pt: 842.0 }
        ],
        outline: []
      }),
      search_pdf: async (args) => [],
      render_raster: async () => new Array(64 * 64 * 4).fill(255),
      get_document_outline: async () => [],
      insert_blank_page: async (args) => true,
      journal_image_mutation: async (args) => {
        window.__walImageMutations = window.__walImageMutations || [];
        window.__walImageMutations.push(args);
        return true;
      },
      journal_text_mutation: async (args) => {
        window.__walTextMutations = window.__walTextMutations || [];
        window.__walTextMutations.push(args);
        return true;
      },
      wal_flush: async () => true,
    };
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, args) => {
        if (window.__inkwell_stub && typeof window.__inkwell_stub[cmd] === 'function') {
          return await window.__inkwell_stub[cmd](args);
        }
        return null;
      }
    };
    window.__TAURI__ = {
      core: { invoke: window.__TAURI_INTERNALS__.invoke }
    };
"""


class SmokeHarness:
    """Manages Playwright lifecycle, Tauri IPC stubbing, and check accumulation."""

    def __init__(self, url: str = APP_URL) -> None:
        self.root = ROOT
        self.url = url
        self.errors: list[str] = []
        self.warnings: list[str] = []
        self.results: list[bool] = []
        self._pw_cm = None
        self._pw: Playwright | None = None
        self.b: Browser | None = None
        self.ctx: BrowserContext | None = None
        self.pg: Page | None = None

    def __enter__(self) -> "SmokeHarness":
        self.boot()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def boot(self) -> None:
        """Launch headless Chromium and wire up console/Tauri stubs without navigating yet."""
        self._pw_cm = sync_playwright()
        self._pw = self._pw_cm.__enter__()
        chrome_bin = (
            shutil.which("chromium")
            or shutil.which("google-chrome-stable")
            or shutil.which("chrome")
        )
        launch_opts = {
            "headless": True,
            "args": [
                "--allow-file-access-from-files",
                "--force-device-scale-factor=1",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
            ],
        }
        if chrome_bin:
            launch_opts["executable_path"] = chrome_bin
        self.b = self._pw.chromium.launch(**launch_opts)
        self.ctx = self.b.new_context(
            viewport={"width": 1360, "height": 860},
            permissions=["clipboard-read", "clipboard-write"],
        )
        self.pg = self.ctx.new_page()
        self.pg.add_init_script(TAURI_INIT_SCRIPT)
        self.pg.on(
            "console",
            lambda m: (
                self.errors
                if m.type == "error"
                else self.warnings
                if m.type == "warning"
                else []
            ).append(m.text),
        )
        self.pg.on("pageerror", lambda e: self.errors.append(str(e)))

    def ensure_whiteboard_ready(self) -> None:
        """Navigate to the app and open a blank whiteboard if the welcome overlay is shown."""
        assert self.pg is not None
        if self.pg.url == "about:blank":
            self.pg.goto(self.url)
            self.pg.wait_for_timeout(500)
        welcome_btn = self.pg.locator("#btnWelcomeNewNote")
        if welcome_btn.count() > 0 and welcome_btn.is_visible():
            welcome_btn.click()
            self.pg.wait_for_timeout(150)
            confirm_btn = self.pg.locator("#btnConfirmInsertPage")
            if confirm_btn.count() > 0 and confirm_btn.is_visible():
                confirm_btn.click()
            self.pg.wait_for_timeout(300)

    def check(self, name: str, cond: object, note: str = "") -> None:
        """Record one assertion result and print a formatted status line."""
        self.results.append(bool(cond))
        status = "PASS" if cond else "FAIL"
        print(f"  [{status}] {name}" + (f"   {note}" if note else ""), flush=True)

    def close(self) -> None:
        if self.b is not None:
            self.b.close()
            self.b = None
        if self._pw_cm is not None:
            self._pw_cm.__exit__(None, None, None)
            self._pw_cm = None
            self._pw = None
