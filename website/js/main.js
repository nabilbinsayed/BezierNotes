/* ============================================================================
 * BezierNotes Product Page: Interactions, Student Showcase, Tablet Demo & CLI
 * ========================================================================== */

(function () {
  'use strict';

  const FALLBACK_VERSION = 'v0.7.0';
  const RELEASES_URL = 'https://github.com/nabilbinsayed/BezierNotes/releases/latest';

  // 1. Scrolled header separation + reading progress hairline
  const header = document.getElementById('site-header');
  const progressBar = document.getElementById('scroll-progress');
  function syncHeader() {
    if (header) {
      header.classList.toggle('is-scrolled', window.scrollY > 18);
    }
    if (progressBar) {
      const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const pct = Math.min(1, Math.max(0, window.scrollY / maxScroll));
      progressBar.style.transform = `scaleX(${pct.toFixed(4)})`;
    }
  }
  window.addEventListener('scroll', syncHeader, { passive: true });
  syncHeader();

  // 2. Light / Dark theme toggle (persisted)
  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem('bn.theme', next);
      } catch (e) {}
    });
  }

  // 3. File over App: Format Reality Switcher
  const foaData = {
    pdf: {
      title: 'One file that outlives every app',
      summary: 'Send your annotated notes straight to a classmate, open them on your phone, or keep editing in Acrobat, Drawboard, or Okular without converting anything.',
      sizeLabel: '+2 MB vector ink',
      sizePct: 14,
      tone: 'good',
      facts: [
        ['Pressure sensitivity', 'Free for everyone on Windows and Linux, never paywalled'],
        ['Send to a classmate', 'Just send the PDF. No app install or sidecar folder needed'],
        ['Long textbooks', 'Renders vector pages on demand without rasterising or bloating'],
      ],
    },
    vault: {
      title: 'Locked inside one note app',
      summary: 'OneNote (.one), Xournal++ (.xopp), and Rnote (.rnote) keep ink outside standard PDFs. Opening them elsewhere breaks your edits or demands an export step.',
      sizeLabel: '1 GB+ bloated vault',
      sizePct: 92,
      tone: 'warn',
      facts: [
        ['Pressure sensitivity', 'Varies by app and platform; often desktop-only'],
        ['Send to a classmate', 'Receiver needs the same app installed or an exported copy'],
        ['Long textbooks', '1,200-page PDFs easily balloon past 1 GB in proprietary caches'],
      ],
    },
    paid: {
      title: 'Either smooth canvas or good PDFs, rarely both',
      summary: 'Whiteboard apps feel great for blank sheets but struggle with long textbooks, while free PDF readers drop stylus feel and paid editors lock pressure ink behind subscriptions.',
      sizeLabel: 'Paywall or export step',
      sizePct: 58,
      tone: 'mid',
      facts: [
        ['Pressure sensitivity', 'Paywalled in editors like Drawboard; missing in Chrome and Edge'],
        ['Send to a classmate', 'Whiteboards force manual PDF exports that flatten your ink'],
        ['Long textbooks', 'Infinite canvases are not built to jump through 1,200-page books'],
      ],
    },
  };

  const foaPanel = document.getElementById('foa-panel');
  const foaTitle = document.getElementById('foa-title');
  const foaSummary = document.getElementById('foa-summary');
  const foaSize = document.getElementById('foa-size');
  const foaFill = document.getElementById('foa-meter-fill');
  const foaFacts = document.getElementById('foa-facts');

  function renderFoa(key) {
    const item = foaData[key] || foaData.pdf;
    const apply = () => {
      if (foaTitle) foaTitle.textContent = item.title;
      if (foaSummary) foaSummary.textContent = item.summary;
      if (foaSize) foaSize.textContent = item.sizeLabel;
      if (foaFill) {
        foaFill.style.width = `${item.sizePct}%`;
        foaFill.dataset.tone = item.tone;
      }
      if (foaFacts) {
        foaFacts.innerHTML = item.facts
          .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
          .join('');
      }
    };
    if (foaPanel) {
      foaPanel.classList.add('is-fading');
      setTimeout(() => {
        apply();
        foaPanel.classList.remove('is-fading');
      }, 90);
    } else {
      apply();
    }
  }

  document.querySelectorAll('[data-foa]').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('[data-foa]').forEach((t) => {
        t.setAttribute('aria-selected', String(t === tab));
      });
      renderFoa(tab.dataset.foa || 'pdf');
    });
  });

  // 4. Course Pack Workspace Preview (Split view leads by default + Day/Night slider)
  const wsViews = {
    'split-view': {
      src: '/assets/split-view.webp?v=2',
      alt: 'Dual-pane split view in dark mode with a textbook on the left and ruled handwritten notes on the right',
      caption: 'Split view in dark mode: keep the question sheet on the left and write on an inserted ruled page or second PDF on the right, each with its own zoom.',
    },
    'handwritten-notes': {
      src: '/assets/handwritten-notes.webp?v=2',
      alt: 'Handwritten calculus notes on grid paper inside the dark theme workspace',
      caption: 'Handwritten calculus on grid paper with smooth pressure ink, one-click dark mode, and zero pen-up snap.',
    },
    'radial-menu': {
      src: '/assets/radial-menu.webp?v=2',
      alt: 'Stylus barrel-button 6-slot radial quick menu floating over a research paper in dark theme',
      caption: 'Radial quick wheel: tap your pen barrel button or press Q to switch tools right under your tip.',
    },
    workspace: {
      src: '/assets/workspace.webp?v=2',
      alt: 'Single-page light workspace displaying an annotated paper with color-coded tab and floating pen dock',
      caption: 'Clean single-page study view with color-coded tabs, floating pen dock, and live save status.',
    },
    'outline-drawer': {
      src: '/assets/outline-drawer.webp?v=2',
      alt: 'Document outline drawer open beside an annotated paper with multiple color-coded tabs',
      caption: 'Jump across chapters with the outline drawer and keep multiple papers open in color-coded tabs.',
    },
  };

  const wsShell = document.getElementById('workspace-shell');
  const wsActiveImg = document.getElementById('ws-active-img');
  const wsCaption = document.getElementById('ws-caption');
  const wsTabsPanel = document.getElementById('ws-tabs-panel');
  const wsComparePanel = document.getElementById('ws-compare-panel');

  document.querySelectorAll('[data-ws-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const key = tab.dataset.wsTab;
      const view = wsViews[key];
      if (!view) return;
      document.querySelectorAll('[data-ws-tab]').forEach((t) => {
        t.setAttribute('aria-selected', String(t === tab));
      });
      if (wsShell && tab.dataset.stock) {
        wsShell.dataset.stock = tab.dataset.stock;
      }
      if (wsActiveImg) {
        wsActiveImg.style.opacity = '0.35';
        wsActiveImg.src = view.src;
        wsActiveImg.alt = view.alt;
        requestAnimationFrame(() => {
          wsActiveImg.style.opacity = '1';
        });
      }
      if (wsCaption) {
        wsCaption.textContent = view.caption;
      }
    });
  });

  document.querySelectorAll('[data-ws-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.wsMode;
      document.querySelectorAll('[data-ws-mode]').forEach((b) => {
        b.setAttribute('aria-checked', String(b === btn));
      });
      if (wsTabsPanel && wsComparePanel) {
        const isCompare = mode === 'compare';
        wsTabsPanel.hidden = isCompare;
        wsComparePanel.hidden = !isCompare;
      }
    });
  });

  const compareStage = document.getElementById('compare-stage');
  const compareRange = document.getElementById('compare-range');
  if (compareStage && compareRange) {
    const syncSplit = () => {
      compareStage.style.setProperty('--split', compareRange.value + '%');
    };
    compareRange.addEventListener('input', syncSplit);
    syncSplit();
  }

  // 5. Interactive Pane-Locked Pen Tablet Area Visualizer
  const tabletDemo = document.getElementById('tablet-demo');
  const tabletPad = document.getElementById('tablet-pad');
  const tabletCursor = document.getElementById('tablet-cursor');
  const screenCursor = document.getElementById('screen-cursor');
  const tabletReadout = document.getElementById('tablet-mode-readout');
  const tabletPadHint = document.getElementById('tablet-pad-hint');

  let tabletMode = 'locked';
  let padX = 0.56;
  let padY = 0.48;

  function syncTabletVisual() {
    if (tabletDemo) tabletDemo.dataset.tabletMode = tabletMode;
    const clampedX = Math.max(0.03, Math.min(0.97, padX));
    const clampedY = Math.max(0.06, Math.min(0.94, padY));

    if (tabletCursor) {
      tabletCursor.style.left = `${(clampedX * 100).toFixed(1)}%`;
      tabletCursor.style.top = `${(clampedY * 100).toFixed(1)}%`;
    }
    if (screenCursor) {
      // Full mode spans 0..100% of screen width; locked mode maps 100% of pad into the right 50..100% writing pane
      const sx = tabletMode === 'locked' ? 50 + clampedX * 50 : clampedX * 100;
      screenCursor.style.left = `${sx.toFixed(1)}%`;
      screenCursor.style.top = `${(clampedY * 100).toFixed(1)}%`;
    }
    if (tabletReadout) {
      tabletReadout.textContent = tabletMode === 'locked'
        ? '100% of pad mapped to writing pane'
        : '50% of pad wasted on read-only textbook';
    }
  }

  document.querySelectorAll('[data-tablet-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tabletMode = btn.dataset.tabletMode === 'full' ? 'full' : 'locked';
      document.querySelectorAll('[data-tablet-mode]').forEach((b) => {
        b.setAttribute('aria-checked', String(b === btn));
      });
      syncTabletVisual();
    });
  });

  if (tabletPad) {
    const updateFromPointer = (e) => {
      const rect = tabletPad.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      padX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      padY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      syncTabletVisual();
    };
    tabletPad.addEventListener('pointermove', updateFromPointer);
    tabletPad.addEventListener('pointerdown', (e) => {
      updateFromPointer(e);
      if (tabletPadHint) {
        tabletPadHint.textContent = tabletMode === 'locked'
          ? 'Writing at full tablet scale'
          : 'Notice half the pad sits on the textbook';
      }
    });
    tabletPad.addEventListener('keydown', (e) => {
      const step = 0.08;
      if (e.key === 'ArrowLeft') { padX = Math.max(0.03, padX - step); }
      else if (e.key === 'ArrowRight') { padX = Math.min(0.97, padX + step); }
      else if (e.key === 'ArrowUp') { padY = Math.max(0.06, padY - step); }
      else if (e.key === 'ArrowDown') { padY = Math.min(0.94, padY + step); }
      else return;
      e.preventDefault();
      syncTabletVisual();
    });
  }
  syncTabletVisual();

  // 6. Interactive Keyboard & Accessibility Dock Showcase
  const a11yEntries = {
    targets: {
      title: '44×44 px targets & visible focus',
      desc: 'Every button, tab, and slider honors touch-target sizing and crisp high-contrast focus rings across Light, Dark, and Sepia themes.',
    },
    swap: {
      title: 'Swap last two tools with one tap',
      desc: 'Tap Space to bounce between pen and highlighter mid-lecture. Hold Space to pan the page without dropping your stylus.',
    },
    radial: {
      title: 'Radial wheel under your pen tip',
      desc: 'Press Q or click your stylus barrel button to open a 6-tool wheel right where you are writing, with zero eye travel.',
    },
    palette: {
      title: 'Every command searchable with Ctrl+K',
      desc: 'Jump to tools, page insertion, split view, or export without leaving the keyboard, backed by customizable portable keymaps.',
    },
    pressure: {
      title: 'Custom pressure curve & barrel remapping',
      desc: 'Tune light vs heavy pressure feel, tilt support, palm rejection, and side-button actions for Huion, Wacom, and XP-Pen tablets.',
    },
    contrast: {
      title: 'Low-glare reading for long nights',
      desc: 'Switch harsh white PDFs to Dark Paper or Archival Sepia, with full light and dark app chrome that follows your OS theme.',
    },
  };

  const a11yTitle = document.getElementById('a11y-title');
  const a11yDesc = document.getElementById('a11y-desc');
  const a11yBtns = Array.from(document.querySelectorAll('[data-a11y-key]'));

  function selectA11y(key, activeBtn) {
    const info = a11yEntries[key];
    if (!info) return;
    a11yBtns.forEach((b) => b.setAttribute('aria-pressed', String(b === activeBtn)));
    if (a11yTitle) a11yTitle.textContent = info.title;
    if (a11yDesc) a11yDesc.textContent = info.desc;
  }

  a11yBtns.forEach((btn) => {
    const key = btn.dataset.a11yKey || 'targets';
    btn.addEventListener('click', () => selectA11y(key, btn));
    btn.addEventListener('focus', () => selectA11y(key, btn));
  });

  // 7. Toolkit Card 1: Interactive Mini Stationery Specimen
  const paperPreview = document.getElementById('tk-paper-preview');
  const paperLabel = document.getElementById('tk-paper-label');
  if (paperPreview) {
    paperPreview.querySelectorAll('[data-paper-pat]').forEach((chip) => {
      chip.addEventListener('click', () => {
        paperPreview.querySelectorAll('[data-paper-pat]').forEach((c) => c.classList.remove('is-active'));
        chip.classList.add('is-active');
        paperPreview.dataset.pattern = chip.dataset.paperPat || 'cornell';
        paperPreview.dataset.tone = chip.dataset.paperTone || 'ivory';
        if (paperLabel && chip.dataset.paperName) {
          paperLabel.textContent = chip.dataset.paperName;
        }
      });
    });
  }

  // 8. Toolkit Card 2: Interactive Hold-to-Snap Toggle
  const shapesStage = document.getElementById('tk-shapes-stage');
  const snapToggle = document.getElementById('snap-toggle');
  if (shapesStage && snapToggle) {
    snapToggle.addEventListener('click', () => {
      const snapped = shapesStage.classList.toggle('is-snapped');
      snapToggle.classList.toggle('is-active', snapped);
      snapToggle.setAttribute('aria-pressed', String(snapped));
      snapToggle.textContent = snapped ? 'Hold to snap: On' : 'Hold to snap: Off';
    });
  }

  // 9. Laptop to Phone & Two-Way Compatibility Switcher
  const compatScenarios = {
    twoway: {
      title: 'One file. Every app.',
      summary: 'Open a PDF marked up in Drawboard, Acrobat, or Preview and keep editing those strokes here. Hit Ctrl+S, and the exact same file stays editable back in those apps.',
      facts: [
        ['Incoming', 'Edits ink, highlights, shapes, and notes started elsewhere'],
        ['Outgoing', 'Writes standard PDF annotations with zero sidecar files'],
        ['Fallback', 'Recovers editable ink even if metadata gets stripped'],
      ],
    },
    phone: {
      title: 'Sync any folder you already use.',
      summary: 'Save inside Google Drive Desktop, OneDrive, Dropbox, or Syncthing to read your notes on your phone. Note: the Google Drive Android app previewer skips standard /Ink strokes. Your work is safe; open it in your phone browser, Samsung Notes, Moon+ Reader, or export a flattened copy.',
      facts: [
        ['Auto merge', 'Conflicting edits from two laptops merge cleanly'],
        ['Deletions', 'Erased strokes stay erased after syncing'],
        ['No account', 'No paid cloud, telemetry, or lock-in'],
      ],
    },
    viewers: {
      title: 'Crisp in desktop viewers and print.',
      summary: 'Your saved PDF renders identically in Chrome, Edge, Acrobat, Okular, Preview, and printed exam handouts.',
      facts: [
        ['Vector ink', 'Sharp at any zoom level, never pixelated'],
        ['Flatten', 'One-click read-only copy for sharing or submission'],
        ['Original', 'Extract the clean, unannotated PDF anytime'],
      ],
    },
    crash: {
      title: 'Protected mid-lecture.',
      summary: 'Unsaved strokes are flushed immediately to a local journal outside your cloud folder so you never lose work or spam Drive.',
      facts: [
        ['Auto restore', 'Brings back ink and page edits on reopen'],
        ['Quiet sync', 'Keeps temp files out of synced cloud folders'],
        ['Safe close', 'Warns clearly if the PDF changed externally on disk'],
      ],
    },
  };

  const compatTitle = document.getElementById('compat-title');
  const compatSummary = document.getElementById('compat-summary');
  const compatFacts = document.getElementById('compat-facts');

  document.querySelectorAll('[data-compat]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const scenario = compatScenarios[tab.dataset.compat];
      if (!scenario) return;
      document.querySelectorAll('[data-compat]').forEach((t) => {
        t.setAttribute('aria-selected', String(t === tab));
      });
      const compatPanel = document.getElementById('compat-panel');
      const apply = () => {
        if (compatTitle) compatTitle.textContent = scenario.title;
        if (compatSummary) compatSummary.textContent = scenario.summary;
        if (compatFacts) {
          compatFacts.innerHTML = scenario.facts
            .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
            .join('');
        }
      };
      if (compatPanel) {
        compatPanel.classList.add('is-fading');
        setTimeout(() => {
          apply();
          compatPanel.classList.remove('is-fading');
        }, 90);
      } else {
        apply();
      }
    });
  });

  // 10. Headless CLI interactive tabs & clipboard copy
  const cliSnippets = {
    merge: {
      raw: 'beziernotes merge notes.pdf "notes (conflicted copy).pdf" -o notes-merged.pdf',
      html: [
        '<span class="tok-dim"># Merge two conflict copies of one notebook</span>',
        '<span class="tok-cmd">$</span> beziernotes merge notes.pdf \\',
        '    "notes (conflicted copy).pdf" -o merged.pdf',
        '',
        'Matched base document',
        'Merged 418 strokes, 14 notes, 3 bookmarks',
        'Saved -> merged.pdf',
      ].join('\n'),
    },
    info: {
      raw: 'beziernotes info lecture-07.pdf',
      html: [
        '<span class="tok-dim"># Inspect pages, annotations, and devices</span>',
        '<span class="tok-cmd">$</span> beziernotes info lecture-07.pdf',
        '',
        'Pages:      18 (2 inserted ruled sheets)',
        'Objects:    312 strokes · 9 text notes · 4 highlights',
        'Devices:    thinkpad-linux, desktop-win',
      ].join('\n'),
    },
    validate: {
      raw: 'beziernotes validate lecture-07.pdf',
      html: [
        '<span class="tok-dim"># Check PDF structure and annotation integrity</span>',
        '<span class="tok-cmd">$</span> beziernotes validate lecture-07.pdf',
        '',
        'PDF structure:       OK',
        'Vector ink paths:    OK (312 strokes)',
        'Recovery fallback:   OK',
        'Metadata checksum:   OK',
      ].join('\n'),
    },
    export: {
      raw: 'beziernotes export lecture-07.pdf -o handout.pdf --flatten',
      html: [
        '<span class="tok-dim"># Export a flattened read-only vector PDF for sharing</span>',
        '<span class="tok-cmd">$</span> beziernotes export lecture-07.pdf -o handout.pdf --flatten',
        '',
        'Flattened 18 pages with vector ink preserved',
        'Saved -> handout.pdf',
      ].join('\n'),
    },
  };

  let activeCliKey = 'merge';
  const cliCodeEl = document.getElementById('cli-code');
  const cliCopyBtn = document.getElementById('cli-copy');

  function renderCli(key) {
    const entry = cliSnippets[key] || cliSnippets.merge;
    activeCliKey = key;
    if (cliCodeEl) cliCodeEl.innerHTML = entry.html;
    if (cliCopyBtn) cliCopyBtn.textContent = 'Copy';
  }

  document.querySelectorAll('[data-cli]').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('[data-cli]').forEach((t) => {
        t.setAttribute('aria-selected', String(t === tab));
      });
      renderCli(tab.dataset.cli || 'merge');
    });
  });

  if (cliCopyBtn) {
    cliCopyBtn.addEventListener('click', async () => {
      const entry = cliSnippets[activeCliKey];
      if (!entry) return;
      try {
        await navigator.clipboard.writeText(entry.raw);
        cliCopyBtn.textContent = 'Copied';
        setTimeout(() => {
          cliCopyBtn.textContent = 'Copy';
        }, 1800);
      } catch (e) {
        cliCopyBtn.textContent = 'Failed';
      }
    });
  }
  renderCli('merge');

  const cliDetails = document.getElementById('cli');
  const powerToggleLabel = document.querySelector('.power-toggle-label');
  if (cliDetails) {
    cliDetails.addEventListener('toggle', () => {
      if (powerToggleLabel) {
        powerToggleLabel.textContent = cliDetails.open ? 'Hide CLI' : 'Show CLI';
      }
      if (cliDetails.open) {
        requestAnimationFrame(() => document.dispatchEvent(new CustomEvent('bn:seg-update')));
      }
    });
  }

  // 11. OS-aware hero + release table highlight & live GitHub Release lookup
  function detectOS() {
    const ua = (navigator.userAgent || '').toLowerCase();
    const plat = (navigator.platform || '').toLowerCase();
    if (/android|iphone|ipad|ipod|mobile|blackberry|iemobile|opera mini/.test(ua)) {
      return 'mobile';
    }
    if (ua.includes('win') || plat.includes('win')) return 'windows';
    if (ua.includes('mac') || plat.includes('mac')) return 'macos';
    if (ua.includes('linux') || plat.includes('linux')) return 'linux';
    return 'generic';
  }

  const os = detectOS();
  const osLabel = {
    windows: 'Windows',
    linux: 'Linux',
  }[os] || null;

  const heroDownloadLabel = document.getElementById('hero-download-label');
  const releasePrimaryLabel = document.getElementById('release-primary-label');
  const releasePrimaryBtn = document.getElementById('release-primary-btn');

  if (heroDownloadLabel && osLabel) {
    heroDownloadLabel.textContent = `Download for ${osLabel}`;
  }

  function findAssetUrl(assets, suffix) {
    if (!Array.isArray(assets)) return null;
    const match = assets.find(
      (a) => a && typeof a.name === 'string' && a.name.endsWith(suffix) && typeof a.browser_download_url === 'string'
    );
    return match ? match.browser_download_url : null;
  }

  const FALLBACK_PRIMARY_ASSETS = {
    windows: 'https://github.com/nabilbinsayed/BezierNotes/releases/download/v0.7.0/BezierNotes_0.7.0_x64-setup.exe',
    linux: 'https://github.com/nabilbinsayed/BezierNotes/releases/download/v0.7.0/BezierNotes_0.7.0_amd64.AppImage',
  };

  function applyReleaseInfo(version, url, assets) {
    const primarySuffix = os === 'windows' ? 'x64-setup.exe' : os === 'linux' ? 'amd64.AppImage' : null;
    const directPrimary = primarySuffix
      ? (findAssetUrl(assets, primarySuffix) || FALLBACK_PRIMARY_ASSETS[os])
      : null;

    if (releasePrimaryLabel) {
      releasePrimaryLabel.textContent = osLabel
        ? `Download ${version} for ${osLabel}`
        : `Download ${version} on GitHub`;
    }
    if (releasePrimaryBtn) {
      releasePrimaryBtn.href = directPrimary || url || RELEASES_URL;
      if (directPrimary) {
        releasePrimaryBtn.removeAttribute('target');
        releasePrimaryBtn.setAttribute('rel', 'noopener');
      } else {
        releasePrimaryBtn.setAttribute('target', '_blank');
        releasePrimaryBtn.setAttribute('rel', 'noopener noreferrer');
      }
    }

    if (Array.isArray(assets)) {
      document.querySelectorAll('.release-table a[data-asset-match]').forEach((link) => {
        const suffix = link.getAttribute('data-asset-match');
        const assetUrl = suffix ? findAssetUrl(assets, suffix) : null;
        if (assetUrl) {
          link.setAttribute('href', assetUrl);
        }
      });
    }
  }

  if (os === 'windows' || os === 'linux') {
    document.querySelectorAll('.release-table tbody tr[data-os]').forEach((row) => {
      if (row.dataset.os === os) {
        row.classList.add('is-detected');
      }
    });
  }

  applyReleaseInfo(FALLBACK_VERSION, RELEASES_URL, null);

  fetch('https://api.github.com/repos/nabilbinsayed/BezierNotes/releases/latest', {
    headers: { Accept: 'application/vnd.github+json' },
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data && typeof data.tag_name === 'string' && data.html_url) {
        applyReleaseInfo(data.tag_name, data.html_url, data.assets);
      }
    })
    .catch(() => {});

  // 12. Sliding indicator pills inside all .segmented controls
  function initSegmentedSliders() {
    const groups = Array.from(document.querySelectorAll('.segmented'));
    const updaters = [];

    groups.forEach((group) => {
      const indicator = document.createElement('span');
      indicator.className = 'seg-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      group.prepend(indicator);
      group.classList.add('has-slider');

      const update = () => {
        const active = group.querySelector('.seg-item[aria-checked="true"], .seg-item[aria-selected="true"]');
        if (!active) return;
        const left = active.offsetLeft;
        const top = active.offsetTop;
        const width = active.offsetWidth;
        const height = active.offsetHeight;
        if (width === 0 || height === 0) return;
        indicator.style.width = `${width}px`;
        indicator.style.height = `${height}px`;
        indicator.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        indicator.classList.add('is-ready');
      };

      group.querySelectorAll('.seg-item').forEach((btn) => {
        btn.addEventListener('click', () => requestAnimationFrame(update));
      });
      updaters.push(update);
      requestAnimationFrame(update);
    });

    const refreshAll = () => updaters.forEach((fn) => fn());
    window.addEventListener('resize', refreshAll);
    document.addEventListener('bn:seg-update', () => requestAnimationFrame(refreshAll));
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(refreshAll);
    }
  }
  initSegmentedSliders();

  // 13. Smooth scroll-triggered editorial reveals + subtle hero desk parallax
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reducedMotion) {
    const deskImgs = Array.from(document.querySelectorAll('.hero-desk-img'));
    let parallaxTicking = false;
    function updateParallax() {
      parallaxTicking = false;
      if (window.innerWidth <= 960) {
        deskImgs.forEach((img) => { img.style.transform = ''; });
        return;
      }
      const y = Math.min(window.scrollY, 900);
      const shift = y * 0.14;
      deskImgs.forEach((img) => {
        img.style.transform = `translate3d(0, ${shift.toFixed(1)}px, 0)`;
      });
    }
    window.addEventListener('scroll', () => {
      if (!parallaxTicking) {
        parallaxTicking = true;
        requestAnimationFrame(updateParallax);
      }
    }, { passive: true });

    if ('IntersectionObserver' in window) {
      const revealGroups = [
        '#file-over-app .section-head',
        '.foa-visual-col',
        '.foa-compare-col',
        '#ink-lab .section-head',
        '.desk-tray',
        '#workspace .section-head',
        '.workspace-shell',
        '.editorial-col',
        '#ergonomics .section-head',
        '.tablet-demo-card',
        '.a11y-showcase',
        '#toolkit .section-head',
        '.tk-card',
        '.longevity-head',
        '.longevity-panel',
        '.download-head',
        '.release-table-wrap',
        '.power-strip',
      ];

      const targets = Array.from(document.querySelectorAll(revealGroups.join(',')));
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting || entry.boundingClientRect.top < window.innerHeight) {
              entry.target.classList.add('is-revealed');
              io.unobserve(entry.target);
            }
          });
        },
        { rootMargin: '0px 0px 80px 0px', threshold: 0.01 }
      );

      const pending = [];
      targets.forEach((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.top > window.innerHeight * 0.92) {
          const parent = el.parentElement;
          const sibIndex = parent ? Array.from(parent.children).indexOf(el) : 0;
          const stagger = Math.min(sibIndex % 4, 3) * 45;
          el.style.setProperty('--reveal-delay', `${stagger}ms`);
          el.classList.add('reveal');
          io.observe(el);
          pending.push(el);
        }
      });

      window.addEventListener('scroll', () => {
        const cutoff = window.innerHeight + 60;
        for (let i = pending.length - 1; i >= 0; i--) {
          const el = pending[i];
          if (el.getBoundingClientRect().top <= cutoff) {
            el.classList.add('is-revealed');
            io.unobserve(el);
            pending.splice(i, 1);
          }
        }
      }, { passive: true });
    }
  }
})();
