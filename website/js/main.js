/* ============================================================================
 * BezierNotes Product Page — Interactions, Course Pack Preview, CLI & Releases
 * ========================================================================== */

(function () {
  'use strict';

  const FALLBACK_VERSION = 'v0.5.0';
  const RELEASES_URL = 'https://github.com/nabilbinsayed/BezierNotes/releases/latest';

  // 1. Scrolled header separation
  const header = document.getElementById('site-header');
  function syncHeader() {
    if (!header) return;
    header.classList.toggle('is-scrolled', window.scrollY > 18);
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

  // 3. Course Pack Workspace Preview (Tabs + Light/Dark Split Comparison)
  const wsViews = {
    workspace: {
      src: '/assets/workspace.webp',
      alt: 'Single-page light workspace displaying an annotated paper with goldenrod cardstock tab and floating ink dock',
      caption: 'Single-page study workspace with deterministic goldenrod cardstock tab, floating ink dock, and live saved status.',
    },
    'split-view': {
      src: '/assets/split-view.webp',
      alt: 'Dual-pane split view in dark mode with a paper on the left and ruled handwritten notes on the right',
      caption: 'Dual-pane split view in dark mode: read a textbook on the left while taking ruled vector notes on the right, each with independent zoom.',
    },
    'radial-menu': {
      src: '/assets/radial-menu.webp',
      alt: 'Stylus barrel-button 6-slot radial quick menu floating over a research paper in dark theme',
      caption: 'Stylus radial quick menu: six-slot barrel-button tool wheel designed for indirect pen tablets and touchscreens.',
    },
    'outline-drawer': {
      src: '/assets/outline-drawer.webp',
      alt: 'Hierarchical document outline drawer open beside an annotated paper with multiple cardstock tabs',
      caption: 'Hierarchical document outline and multi-tab cardstock bar for moving quickly across long textbooks and course packs.',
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

  // 4. Three-Layer PDF interactive focus list & Compatibility Switcher
  document.querySelectorAll('.layer-item').forEach((item) => {
    item.addEventListener('click', () => {
      document.querySelectorAll('.layer-item').forEach((el) => {
        el.setAttribute('aria-selected', String(el === item));
      });
    });
  });

  const compatScenarios = {
    readers: {
      title: 'Acrobat, Chrome, Edge, Preview, Okular, and mobile readers',
      summary: "Every ink stroke renders from standard filled vector paths inside each page's appearance stream, so handwriting, highlights, signatures, inserted pages, and Bangla or Latin text notes look identical with zero plugins.",
      facts: [
        ['Visual fidelity', 'Vector filled ribbons crisp at 6400% zoom and native print'],
        ['Interoperability', 'Standard /Annot objects viewable, searchable, and deletable'],
        ['Private sidecar', 'Silently ignored per ISO 32000 second-class-name rules'],
      ],
    },
    stripped: {
      title: 'Edited and re-saved by an external PDF tool that strips private streams',
      summary: 'Your visual appearance survives intact. When reopened in BezierNotes, the app detects the missing or mismatched sidecar hash, informs you transparently, and reconstructs editable strokes straight from standard /InkList centrelines.',
      facts: [
        ['Recovery path', 'Automatic fallback to /InkList + /AP stroke reconstruction'],
        ['Data safety', 'Never fails to open and never silently discards prior ink'],
        ['Forward compatibility', 'Version-gated Inkw_Ver opens newer files read-only rather than overwriting'],
      ],
    },
    sync: {
      title: 'Opened in BezierNotes on another laptop via Drive, OneDrive, Dropbox, or Syncthing',
      summary: 'BezierNotes reads the embedded zstd-compressed CBOR sidecar (~30 to 60 KB per dense handwritten page) to restore raw pressure samples, layers, and infinite-canvas coordinates, and merges forked conflict copies automatically.',
      facts: [
        ['Lossless editing', 'Raw (x, y, pressure, t) samples, user layers, and undoable partial erase'],
        ['Conflict merge', 'Sidecar v2 Lamport clocks and tombstones union-merge both devices cleanly'],
        ['Zero sync thrashing', 'Crash-safe WAL stays local outside synced folders until you save'],
      ],
    },
    decades: {
      title: 'Archived on a drive and opened twenty years from now',
      summary: 'No account to renew, no legacy format converter to hunt down, and no cloud server that can shut off. Your notebook is a self-contained ISO 32000 PDF whose original base bytes were preserved by append-only incremental saves.',
      facts: [
        ['Longevity', 'Open international ISO 32000 standard supported everywhere'],
        ['Original recovery', 'Export Original extracts the clean unannotated source PDF'],
        ['Ownership', 'Free, MIT licensed, local-first files under your complete control'],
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
      if (compatPanel) {
        compatPanel.classList.add('is-fading');
        setTimeout(() => {
          if (compatTitle) compatTitle.textContent = scenario.title;
          if (compatSummary) compatSummary.textContent = scenario.summary;
          if (compatFacts) {
            compatFacts.innerHTML = scenario.facts
              .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
              .join('');
          }
          compatPanel.classList.remove('is-fading');
        }, 90);
      } else {
        if (compatTitle) compatTitle.textContent = scenario.title;
        if (compatSummary) compatSummary.textContent = scenario.summary;
        if (compatFacts) {
          compatFacts.innerHTML = scenario.facts
            .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
            .join('');
        }
      }
    });
  });

  // 5. Headless CLI interactive tabs & clipboard copy
  const cliSnippets = {
    merge: {
      raw: 'beziernotes merge notes.pdf "notes (conflicted copy).pdf" -o notes-merged.pdf',
      html: [
        '<span class="tok-dim"># CRDT union-merge two conflict copies of one notebook</span>',
        '<span class="tok-cmd">$</span> beziernotes merge notes.pdf \\',
        '    "notes (conflicted copy).pdf" -o merged.pdf',
        '',
        '<span class="tok-dim">Sidecar v2 verified · common base document matched</span>',
        'Merged 418 strokes, 14 notes, 3 bookmarks (2 tombstones)',
        'Wrote incremental ISO 32000 PDF -> merged.pdf',
      ].join('\n'),
    },
    info: {
      raw: 'beziernotes info lecture-07.pdf',
      html: [
        '<span class="tok-dim"># Inspect pages, sidecar schema, generation, and peer devices</span>',
        '<span class="tok-cmd">$</span> beziernotes info lecture-07.pdf',
        '',
        'Pages:      18 (2 inserted ruled sheets)',
        'Sidecar:    v2 · generation 14 · zstd-cbor (42.8 KB)',
        'Objects:    312 vector ribbons · 9 text notes · 4 highlights',
        'Devices:    thinkpad-linux, desktop-win',
      ].join('\n'),
    },
    validate: {
      raw: 'beziernotes validate lecture-07.pdf',
      html: [
        '<span class="tok-dim"># Verify PDF xref structure, appearance streams, and sidecar integrity</span>',
        '<span class="tok-cmd">$</span> beziernotes validate lecture-07.pdf',
        '',
        'PDF header & xref stream:   OK',
        'Visual ribbon streams:      OK (312 filled paths)',
        'Semantic /Annot fallback:   OK (/InkList synced)',
        'Sidecar v2 checksum:        OK',
      ].join('\n'),
    },
    export: {
      raw: 'beziernotes export lecture-07.pdf -o handout.pdf --flatten',
      html: [
        '<span class="tok-dim"># Export a flattened read-only vector PDF for sharing or printing</span>',
        '<span class="tok-cmd">$</span> beziernotes export lecture-07.pdf -o handout.pdf --flatten',
        '',
        'Flattened 18 pages with vector ribbons preserved at infinite resolution',
        'Stripped private sidecar -> handout.pdf',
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

  // 6. OS-aware release table highlight & graceful live GitHub Release lookup
  function detectOS() {
    const ua = (navigator.userAgent || '').toLowerCase();
    const plat = (navigator.platform || '').toLowerCase();
    // Check mobile platforms first so Android is never misclassified as desktop Linux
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

  const releasePrimaryLabel = document.getElementById('release-primary-label');
  const releasePrimaryBtn = document.getElementById('release-primary-btn');

  function applyReleaseInfo(version, url) {
    if (releasePrimaryLabel) {
      releasePrimaryLabel.textContent = osLabel
        ? `Download ${version} for ${osLabel}`
        : `Download ${version} on GitHub`;
    }
    if (releasePrimaryBtn && url) {
      releasePrimaryBtn.href = url;
    }
  }

  // Highlight matching desktop OS rows only (never highlight Linux on Android mobile)
  if (os === 'windows' || os === 'linux') {
    document.querySelectorAll('.release-table tbody tr[data-os]').forEach((row) => {
      if (row.dataset.os === os) {
        row.classList.add('is-detected');
      }
    });
  }

  applyReleaseInfo(FALLBACK_VERSION, RELEASES_URL);

  // Non-blocking release tag check (gracefully falls back to v0.5.0 offline)
  fetch('https://api.github.com/repos/nabilbinsayed/BezierNotes/releases/latest', {
    headers: { Accept: 'application/vnd.github+json' },
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data && typeof data.tag_name === 'string' && data.html_url) {
        applyReleaseInfo(data.tag_name, data.html_url);
      }
    })
    .catch(() => {});

  // 7. Sliding indicator pills inside all .segmented controls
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

    window.addEventListener('resize', () => {
      updaters.forEach((fn) => fn());
    });
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => updaters.forEach((fn) => fn()));
    }
  }
  initSegmentedSliders();

  // 8. Smooth scroll-triggered editorial reveals + subtle hero desk parallax
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reducedMotion) {
    // Scroll-linked subtle parallax on the physical hero drafting desk (desktop)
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

    // Editorial scroll reveals (only hide elements currently below the initial viewport)
    if ('IntersectionObserver' in window) {
      const revealGroups = [
        '.vision-story',
        '.promise-row',
        '.inside-pdf .section-head',
        '.cap-item',
        '#ink-lab .section-head',
        '.desk-tray',
        '#workspace .section-head',
        '.workspace-shell',
        '.editorial-col',
        '.studio-figure',
        '.format-content',
        '.longevity-block',
        '#workflow .section-head',
        '.wide-editorial-figure',
        '.ledger-cell',
        '.cli-copy',
        '.terminal-box',
        '.download-head',
        '.release-table-wrap',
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

      // Stagger sibling grid cells gently by column index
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

      // Guarantee elements above or inside viewport after fast anchor/bottom jumps never stay hidden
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
