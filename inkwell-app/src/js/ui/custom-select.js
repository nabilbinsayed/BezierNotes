/**
 * Standardized accessible custom select dropdowns (Course Pack design system).
 * Replaces jarring native WebKitGTK/GTK/OS popups with a theme-aware portal
 * listbox while keeping every underlying <select> intact for JS & tests.
 *
 * Skip opting in on a specific <select> with `data-native-select`.
 */

const CHECK_SVG =
  '<svg class="bn-select-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

const CHEVRON_SVG =
  '<svg class="bn-select-chevron" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';

const ENHANCED_FLAG = '__bnSelectEnhanced';
const MENU_GAP = 6;
const VIEWPORT_PAD = 8;
const MAX_MENU_HEIGHT = 300;
const TYPEAHEAD_RESET_MS = 550;

/** @type {Set<string>} */
const COPY_CLASSES = new Set([
  'export-dpi-select',
  'studio-select',
  'popover-layer-select',
]);

/** @type {Set<string>} */
const COMPACT_CLASSES = new Set([
  'popover-layer-select',
  'export-dpi-select',
  'studio-select',
]);

const protoValueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const protoIndexDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
const protoDisabledDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'disabled');

/** @typedef {{ select: HTMLSelectElement, wrap: HTMLDivElement, trigger: HTMLButtonElement, labelEl: HTMLSpanElement, menu: HTMLDivElement | null, activeIndex: number, items: Array<{ index: number, el: HTMLButtonElement }>, typeBuffer: string, typeTimer: number | null }} SelectInstance */

/** @type {SelectInstance | null} */
let _openInstance = null;
let _uid = 0;
let _globalWired = false;
/** @type {MutationObserver | null} */
let _bodyObserver = null;

/**
 * @param {HTMLSelectElement} select
 * @returns {boolean}
 */
function shouldSkip(select) {
  if (!select || select.tagName !== 'SELECT') return true;
  if (/** @type {any} */ (select)[ENHANCED_FLAG]) return true;
  if (select.hasAttribute('data-native-select')) return true;
  if (select.classList.contains('form-choice')) return true;
  if (select.multiple || select.size > 1) return true;
  if (select.closest('.bn-select-wrap')) return true;
  return false;
}

/**
 * @param {HTMLSelectElement} select
 * @returns {string}
 */
function getLabelText(select) {
  const opt = select.selectedOptions && select.selectedOptions[0]
    ? select.selectedOptions[0]
    : select.options[select.selectedIndex];
  return opt ? (opt.textContent || '').trim() : '';
}

/**
 * @param {SelectInstance} inst
 */
function syncTrigger(inst) {
  const { select, trigger, labelEl, wrap } = inst;
  const text = getLabelText(select);
  labelEl.textContent = text;
  labelEl.classList.toggle('is-empty', text.length === 0);

  const isDisabled = !!select.disabled;
  trigger.disabled = isDisabled;
  wrap.classList.toggle('is-disabled', isDisabled);

  const ariaLabel = select.getAttribute('aria-label');
  if (ariaLabel) {
    trigger.setAttribute('aria-label', ariaLabel);
  } else if (select.id) {
    const lbl = document.querySelector(`label[for="${CSS.escape(select.id)}"]`);
    if (lbl && lbl.textContent) {
      trigger.setAttribute('aria-label', lbl.textContent.trim());
    }
  }
  const title = select.getAttribute('title');
  if (title) trigger.title = title;
  else trigger.removeAttribute('title');
}

/**
 * @param {SelectInstance} inst
 * @param {boolean} [restoreFocus]
 */
function closeMenu(inst, restoreFocus = false) {
  if (!inst) return;
  if (inst.typeTimer !== null) {
    clearTimeout(inst.typeTimer);
    inst.typeTimer = null;
  }
  inst.typeBuffer = '';
  if (inst.menu) {
    inst.menu.remove();
    inst.menu = null;
  }
  inst.items = [];
  inst.activeIndex = -1;
  inst.trigger.setAttribute('aria-expanded', 'false');
  inst.trigger.removeAttribute('aria-activedescendant');
  inst.trigger.removeAttribute('aria-controls');
  inst.wrap.classList.remove('is-open');
  if (_openInstance === inst) _openInstance = null;
  if (restoreFocus && !inst.trigger.disabled) {
    inst.trigger.focus({ preventScroll: true });
  }
}

/**
 * @param {SelectInstance} inst
 */
function positionMenu(inst) {
  const menu = inst.menu;
  if (!menu) return;
  if (!document.body.contains(inst.trigger)) {
    closeMenu(inst, false);
    return;
  }
  const rect = inst.trigger.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    closeMenu(inst, false);
    return;
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const spaceBelow = vh - rect.bottom - MENU_GAP - VIEWPORT_PAD;
  const spaceAbove = rect.top - MENU_GAP - VIEWPORT_PAD;

  menu.style.minWidth = `${Math.max(Math.round(rect.width), 120)}px`;
  menu.style.maxWidth = `${Math.max(vw - VIEWPORT_PAD * 2, 140)}px`;
  menu.style.maxHeight = `${MAX_MENU_HEIGHT}px`;

  // Measure natural height before picking side.
  const naturalH = Math.min(menu.scrollHeight + 2, MAX_MENU_HEIGHT);
  const openAbove = spaceBelow < naturalH && spaceAbove > spaceBelow;
  const availH = Math.max(96, Math.min(MAX_MENU_HEIGHT, openAbove ? spaceAbove : spaceBelow));
  menu.style.maxHeight = `${availH}px`;

  const menuW = Math.min(menu.offsetWidth, vw - VIEWPORT_PAD * 2);
  let left = rect.left;
  if (left + menuW > vw - VIEWPORT_PAD) {
    left = vw - VIEWPORT_PAD - menuW;
  }
  if (left < VIEWPORT_PAD) left = VIEWPORT_PAD;

  menu.style.left = `${Math.round(left)}px`;
  if (openAbove) {
    menu.classList.add('open-above');
    menu.style.top = 'auto';
    menu.style.bottom = `${Math.round(vh - rect.top + MENU_GAP)}px`;
  } else {
    menu.classList.remove('open-above');
    menu.style.bottom = 'auto';
    menu.style.top = `${Math.round(rect.bottom + MENU_GAP)}px`;
  }
}

/**
 * @param {SelectInstance} inst
 * @param {number} optionIndex
 * @param {boolean} [scroll]
 */
function setActiveOption(inst, optionIndex, scroll = true) {
  const target = inst.items.find(it => it.index === optionIndex && !it.el.disabled);
  if (!target) return;
  for (const it of inst.items) {
    it.el.classList.toggle('is-active', it.index === optionIndex);
  }
  inst.activeIndex = optionIndex;
  inst.trigger.setAttribute('aria-activedescendant', target.el.id);
  if (scroll) {
    target.el.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * @param {SelectInstance} inst
 * @param {number} optionIndex
 */
function selectOption(inst, optionIndex) {
  const { select } = inst;
  const opt = select.options[optionIndex];
  if (!opt || opt.disabled) return;
  const changed = select.selectedIndex !== optionIndex;
  if (changed) {
    if (protoIndexDesc && protoIndexDesc.set) {
      protoIndexDesc.set.call(select, optionIndex);
    } else {
      select.selectedIndex = optionIndex;
    }
    syncTrigger(inst);
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    syncTrigger(inst);
  }
  closeMenu(inst, true);
}

/**
 * @param {SelectInstance} inst
 * @param {number} delta
 */
function moveActive(inst, delta) {
  const enabled = inst.items.filter(it => !it.el.disabled);
  if (enabled.length === 0) return;
  let pos = enabled.findIndex(it => it.index === inst.activeIndex);
  if (pos === -1) {
    pos = delta > 0 ? 0 : enabled.length - 1;
  } else {
    pos = (pos + delta + enabled.length) % enabled.length;
  }
  setActiveOption(inst, enabled[pos].index, true);
}

/**
 * @param {SelectInstance} inst
 * @param {string} ch
 */
function handleTypeahead(inst, ch) {
  inst.typeBuffer += ch.toLowerCase();
  if (inst.typeTimer !== null) clearTimeout(inst.typeTimer);
  inst.typeTimer = window.setTimeout(() => {
    inst.typeBuffer = '';
    inst.typeTimer = null;
  }, TYPEAHEAD_RESET_MS);
  const q = inst.typeBuffer;
  const match = inst.items.find(it => {
    if (it.el.disabled) return false;
    const text = (it.el.dataset.label || '').toLowerCase();
    return text.startsWith(q);
  });
  if (match) setActiveOption(inst, match.index, true);
}

/**
 * @param {SelectInstance} inst
 * @param {boolean} [openAtEnd]
 */
function openMenu(inst, openAtEnd = false) {
  if (inst.select.disabled) return;
  if (_openInstance && _openInstance !== inst) closeMenu(_openInstance, false);
  if (inst.menu) return;

  const { select, trigger, wrap } = inst;
  const menu = document.createElement('div');
  const menuId = `bnSelectMenu_${++_uid}`;
  menu.id = menuId;
  menu.className = 'bn-select-menu';
  if (wrap.classList.contains('bn-select-compact')) {
    menu.classList.add('bn-select-menu-compact');
  }
  menu.setAttribute('role', 'listbox');
  const lbl = trigger.getAttribute('aria-label');
  if (lbl) menu.setAttribute('aria-label', lbl);

  /** @type {Array<{ index: number, el: HTMLButtonElement }>} */
  const items = [];
  let flatIdx = 0;

  /**
   * @param {HTMLOptionElement} opt
   */
  const appendOption = opt => {
    const idx = flatIdx++;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = `${menuId}_opt_${idx}`;
    btn.className = 'bn-select-option';
    btn.setAttribute('role', 'option');
    btn.tabIndex = -1;
    const label = (opt.textContent || '').trim();
    btn.dataset.label = label;
    btn.disabled = !!opt.disabled;
    const isSelected = idx === select.selectedIndex;
    btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    if (isSelected) btn.classList.add('is-selected');

    const span = document.createElement('span');
    span.className = 'bn-select-option-label';
    span.textContent = label;
    btn.appendChild(span);

    if (isSelected) {
      btn.insertAdjacentHTML('beforeend', CHECK_SVG);
    }

    btn.addEventListener('pointerenter', () => {
      if (!btn.disabled) setActiveOption(inst, idx, false);
    });
    btn.addEventListener('pointerdown', e => {
      // Prevent trigger blur/outside-click race.
      e.preventDefault();
    });
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      selectOption(inst, idx);
    });

    items.push({ index: idx, el: btn });
    return btn;
  };

  for (const child of Array.from(select.children)) {
    if (child.tagName === 'OPTGROUP') {
      const grp = /** @type {HTMLOptGroupElement} */ (child);
      const header = document.createElement('div');
      header.className = 'bn-select-group-label';
      header.textContent = grp.label || '';
      menu.appendChild(header);
      for (const opt of Array.from(grp.children)) {
        if (opt.tagName === 'OPTION') {
          const btn = appendOption(/** @type {HTMLOptionElement} */ (opt));
          if (grp.disabled) btn.disabled = true;
          menu.appendChild(btn);
        }
      }
    } else if (child.tagName === 'OPTION') {
      menu.appendChild(appendOption(/** @type {HTMLOptionElement} */ (child)));
    }
  }

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'bn-select-empty';
    empty.textContent = 'No options';
    menu.appendChild(empty);
  }

  document.body.appendChild(menu);
  inst.menu = menu;
  inst.items = items;
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-controls', menuId);
  wrap.classList.add('is-open');
  _openInstance = inst;

  positionMenu(inst);

  const selectedEnabled = items.find(it => it.index === select.selectedIndex && !it.el.disabled);
  if (selectedEnabled) {
    setActiveOption(inst, selectedEnabled.index, true);
  } else {
    const enabled = items.filter(it => !it.el.disabled);
    if (enabled.length > 0) {
      setActiveOption(inst, enabled[openAtEnd ? enabled.length - 1 : 0].index, true);
    }
  }
}

/**
 * Wire instance-level property hooks so programmatic `select.value = ...`
 * immediately reflects on the custom trigger without polling.
 * @param {SelectInstance} inst
 */
function hookSelectProperties(inst) {
  const { select } = inst;
  if (protoValueDesc && protoValueDesc.get && protoValueDesc.set) {
    const origGet = protoValueDesc.get;
    const origSet = protoValueDesc.set;
    Object.defineProperty(select, 'value', {
      configurable: true,
      get() { return origGet.call(this); },
      set(v) {
        origSet.call(this, v);
        syncTrigger(inst);
      },
    });
  }
  if (protoIndexDesc && protoIndexDesc.get && protoIndexDesc.set) {
    const origGet = protoIndexDesc.get;
    const origSet = protoIndexDesc.set;
    Object.defineProperty(select, 'selectedIndex', {
      configurable: true,
      get() { return origGet.call(this); },
      set(v) {
        origSet.call(this, v);
        syncTrigger(inst);
      },
    });
  }
  if (protoDisabledDesc && protoDisabledDesc.get && protoDisabledDesc.set) {
    const origGet = protoDisabledDesc.get;
    const origSet = protoDisabledDesc.set;
    Object.defineProperty(select, 'disabled', {
      configurable: true,
      get() { return origGet.call(this); },
      set(v) {
        origSet.call(this, v);
        syncTrigger(inst);
        if (v && _openInstance === inst) closeMenu(inst, false);
      },
    });
  }
}

/**
 * Enhance a single native <select>.
 * @param {HTMLSelectElement} select
 */
export function enhanceSelect(select) {
  if (shouldSkip(select)) return;
  /** @type {any} */ (select)[ENHANCED_FLAG] = true;

  const wrap = document.createElement('div');
  wrap.className = 'bn-select-wrap';
  for (const cls of COPY_CLASSES) {
    if (select.classList.contains(cls)) wrap.classList.add(cls);
  }
  for (const cls of COMPACT_CLASSES) {
    if (select.classList.contains(cls)) wrap.classList.add('bn-select-compact');
  }
  if (select.style.minHeight) {
    wrap.style.minHeight = select.style.minHeight;
  }

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'bn-select-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const labelEl = document.createElement('span');
  labelEl.className = 'bn-select-label';
  trigger.appendChild(labelEl);
  trigger.insertAdjacentHTML('beforeend', CHEVRON_SVG);

  const parent = select.parentNode;
  if (!parent) return;
  parent.insertBefore(wrap, select);
  wrap.appendChild(trigger);
  wrap.appendChild(select);

  select.classList.add('bn-select-native');
  select.setAttribute('tabindex', '-1');
  select.setAttribute('aria-hidden', 'true');

  /** @type {SelectInstance} */
  const inst = {
    select,
    wrap,
    trigger,
    labelEl,
    menu: null,
    activeIndex: -1,
    items: [],
    typeBuffer: '',
    typeTimer: null,
  };

  hookSelectProperties(inst);
  syncTrigger(inst);

  // Clicking the trigger toggles the portal listbox.
  trigger.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    if (inst.menu) closeMenu(inst, false);
    else openMenu(inst, false);
  });

  // Keyboard interactions when trigger has focus.
  trigger.addEventListener('keydown', e => {
    if (select.disabled) return;
    if (!inst.menu) {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        openMenu(inst, false);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        openMenu(inst, true);
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        e.stopPropagation();
        moveActive(inst, 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        e.stopPropagation();
        moveActive(inst, -1);
        break;
      case 'Home': {
        e.preventDefault();
        e.stopPropagation();
        const first = inst.items.find(it => !it.el.disabled);
        if (first) setActiveOption(inst, first.index, true);
        break;
      }
      case 'End': {
        e.preventDefault();
        e.stopPropagation();
        const enabled = inst.items.filter(it => !it.el.disabled);
        if (enabled.length > 0) setActiveOption(inst, enabled[enabled.length - 1].index, true);
        break;
      }
      case 'Enter':
      case ' ':
        e.preventDefault();
        e.stopPropagation();
        if (inst.activeIndex >= 0) selectOption(inst, inst.activeIndex);
        else closeMenu(inst, true);
        break;
      case 'Tab':
        closeMenu(inst, false);
        break;
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          handleTypeahead(inst, e.key);
        }
        break;
    }
  });

  select.addEventListener('change', () => syncTrigger(inst));
  select.addEventListener('input', () => syncTrigger(inst));
  select.addEventListener('focus', () => {
    if (!inst.trigger.disabled) inst.trigger.focus({ preventScroll: true });
  });

  // Watch option rebuilds / label / disabled updates.
  if (typeof MutationObserver !== 'undefined') {
    const mo = new MutationObserver(() => {
      syncTrigger(inst);
      if (inst.menu && _openInstance === inst) {
        closeMenu(inst, false);
      }
    });
    mo.observe(select, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'selected', 'label', 'title', 'aria-label'],
    });
  }
}

/**
 * Upgrade all existing <select> elements and observe future additions.
 */
export function initCustomSelects() {
  if (!_globalWired) {
    _globalWired = true;

    // Close open dropdown before global modal Escape handler sees it.
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && _openInstance) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(_openInstance, true);
      }
    }, true);

    document.addEventListener('pointerdown', e => {
      if (!_openInstance) return;
      const target = /** @type {Node | null} */ (e.target);
      if (target && (_openInstance.wrap.contains(target) || (_openInstance.menu && _openInstance.menu.contains(target)))) {
        return;
      }
      closeMenu(_openInstance, false);
    }, true);

    window.addEventListener('resize', () => {
      if (_openInstance) positionMenu(_openInstance);
    });

    window.addEventListener('scroll', e => {
      if (!_openInstance) return;
      if (_openInstance.menu && e.target instanceof Node && _openInstance.menu.contains(e.target)) {
        return;
      }
      positionMenu(_openInstance);
    }, true);

    window.addEventListener('blur', () => {
      if (_openInstance) closeMenu(_openInstance, false);
    });
  }

  document.querySelectorAll('select').forEach(el => {
    enhanceSelect(/** @type {HTMLSelectElement} */ (el));
  });

  if (!_bodyObserver && typeof MutationObserver !== 'undefined') {
    _bodyObserver = new MutationObserver(mutations => {
      for (const m of mutations) {
        for (const node of Array.from(m.addedNodes)) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.tagName === 'SELECT') {
            enhanceSelect(/** @type {HTMLSelectElement} */ (node));
          } else if (node.querySelector) {
            node.querySelectorAll('select').forEach(s => {
              enhanceSelect(/** @type {HTMLSelectElement} */ (s));
            });
          }
        }
      }
    });
    _bodyObserver.observe(document.body, { childList: true, subtree: true });
  }
}
