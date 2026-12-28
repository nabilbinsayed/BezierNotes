/* ============================================================================
 * BezierNotes Product Page: Interactions & Scroll Motion
 * ========================================================================== */

(function () {
  'use strict';

  const FALLBACK_VERSION = 'v0.7.0';
  const RELEASES_URL = 'https://github.com/nabilbinsayed/BezierNotes/releases/latest';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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

  // 2. Light / Dark theme toggle (persisted) + active hero shot swap
  const themeBtn = document.getElementById('theme-toggle');
  const heroShot = document.getElementById('hero-shot');
  function syncHeroShot(theme) {
    if (!heroShot) return;
    const isDark = theme === 'dark';
    const nextSrc = isDark ? heroShot.dataset.darkSrc : heroShot.dataset.lightSrc;
    const nextAlt = isDark ? heroShot.dataset.darkAlt : heroShot.dataset.lightAlt;
    if (nextSrc && heroShot.getAttribute('src') !== nextSrc) {
      heroShot.setAttribute('src', nextSrc);
    }
    if (nextAlt) {
      heroShot.setAttribute('alt', nextAlt);
    }
  }
  syncHeroShot(document.documentElement.dataset.theme);
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      syncHeroShot(next);
      try {
        localStorage.setItem('bn.theme', next);
      } catch (e) {}
    });
  }

  // 3. Scroll-driven motion (Hero tilt ease + Exploded 3-layer PDF stack)
  const heroTiltFrame = document.getElementById('hero-tilt-frame');
  const heroStylus = document.getElementById('hero-stylus');
  const explodedStack = document.getElementById('exploded-stack');

  function updateScrollMotion() {
    if (reducedMotion) return;

    if (heroTiltFrame) {
      const p = Math.max(0, Math.min(1, window.scrollY / 420));
      heroTiltFrame.style.setProperty('--hero-p', p.toFixed(3));
    }

    if (explodedStack) {
      const rect = explodedStack.getBoundingClientRect();
      const vh = window.innerHeight || 900;
      const progress = Math.max(0, Math.min(1, (vh - rect.top) / (vh * 0.85)));
      explodedStack.style.setProperty('--stack-sep', progress.toFixed(3));
    }
  }

  let scrollTick = false;
  window.addEventListener('scroll', () => {
    if (!scrollTick) {
      scrollTick = true;
      requestAnimationFrame(() => {
        scrollTick = false;
        updateScrollMotion();
      });
    }
  }, { passive: true });
  window.addEventListener('resize', updateScrollMotion);
  updateScrollMotion();

  if (heroStylus && !reducedMotion && window.matchMedia('(pointer: fine)').matches) {
    const heroSec = document.getElementById('top');
    if (heroSec) {
      heroSec.addEventListener('pointermove', (e) => {
        if (window.innerWidth <= 960) return;
        const rect = heroSec.getBoundingClientRect();
        const nx = (e.clientX - rect.left) / Math.max(1, rect.width) - 0.5;
        const ny = (e.clientY - rect.top) / Math.max(1, rect.height) - 0.5;
        heroStylus.style.setProperty('--px', `${(nx * 24).toFixed(1)}px`);
        heroStylus.style.setProperty('--py', `${(ny * 20).toFixed(1)}px`);
      }, { passive: true });
    }
  }

  // 4. Day vs. Night comparison slider
  const compareStage = document.getElementById('compare-stage');
  const compareRange = document.getElementById('compare-range');
  if (compareStage && compareRange) {
    const syncSplit = () => {
      compareStage.style.setProperty('--split', compareRange.value + '%');
    };
    compareRange.addEventListener('input', syncSplit);
    syncSplit();
  }

  // 5. Plain PDF vs. Proprietary Vaults comparison toggle
  const foaData = {
    pdf: {
      title: 'One file that opens everywhere',
      summary: 'Share straight to a classmate or keep editing in Drawboard, Acrobat, Okular, and other PDF apps.',
      sizeLabel: '+2 MB vector ink',
      sizePct: 14,
      tone: 'good',
      facts: [
        ['No format lock-in', 'Open ink from other PDF editors and save edits they can reopen.'],
        ['Zero export chore', 'Your working notebook is already ready to share or submit.'],
      ],
    },
    vault: {
      title: 'Locked formats and bloated caches',
      summary: 'Proprietary note files break on phones, whiteboards choke on long books, and editors like Drawboard and others paywall pressure.',
      sizeLabel: '1 GB+ bloated vault',
      sizePct: 92,
      tone: 'warn',
      facts: [
        ['Locked formats', 'OneNote (.one), Xournal++ (.xopp), Rnote (.rnote), and others break outside their own apps.'],
        ['Paywalled basics', 'Pressure sensitivity is often paywalled or missing in Chrome, Edge, and other browser viewers.'],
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

  // 6. Toolkit Card 1: Interactive Mini Stationery Specimen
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

  // 7. Toolkit Card 2: Interactive Hold-to-Snap Toggle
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

  // 8. Headless CLI interactive tabs & clipboard copy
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
  // 8b. Install-guide code block copy buttons
  document.querySelectorAll('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-copy-target');
      const codeEl = targetId ? document.getElementById(targetId) : null;
      if (!codeEl) return;
      const text = (codeEl.textContent || '').trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = 'Copy';
        }, 1800);
      } catch (e) {
        btn.textContent = 'Failed';
      }
    });
  });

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

  // 9. OS-aware hero + release table highlight & live GitHub Release lookup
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
      document.querySelectorAll('a[data-asset-match]').forEach((link) => {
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

  // 10. Sliding indicator pills inside all .segmented controls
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

  // 11. Subtle scroll-triggered editorial reveals (opacity + 12px translate)
  if (!reducedMotion && 'IntersectionObserver' in window) {
    const revealGroups = [
      '#features .section-head',
      '.showcase-feature',
      '.showcase-card',
      '#file-over-app .section-head',
      '.foa-visual-col',
      '.foa-panel',
      '#ink-lab .section-head',
      '.ink-workbench',
      '#toolkit .section-head',
      '.tk-card',
      '.why-teaser',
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
})();
