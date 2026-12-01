"""Modular Playwright smoke test suites for the InkWell desktop frontend."""

from __future__ import annotations

from . import (
    suite_01_boot_core,
    suite_02_menus_drawers_ink,
    suite_03_wal_split_features,
    suite_04_perf_export_sync,
    suite_05_shapes_forms_waves,
    suite_06_waves_hygiene,
    suite_07_tabs_interop_stylus,
    suite_08_adversarial,
)
from .harness import SmokeHarness

ALL_SUITES = (
    suite_01_boot_core,
    suite_02_menus_drawers_ink,
    suite_03_wal_split_features,
    suite_04_perf_export_sync,
    suite_05_shapes_forms_waves,
    suite_06_waves_hygiene,
    suite_07_tabs_interop_stylus,
    suite_08_adversarial,
)

__all__ = ["ALL_SUITES", "SmokeHarness"]
