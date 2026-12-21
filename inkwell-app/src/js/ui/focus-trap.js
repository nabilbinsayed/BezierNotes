/**
 * Keyboard focus trapping inside open modals.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { $ } from '../core/state.js';

export function getFocusableElements(container) {
  if (!container) return [];
  const selector = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return Array.from(container.querySelectorAll(selector)).filter(el => {
    return el.offsetParent !== null || el.getClientRects().length > 0;
  });
}

export function initModalFocusTrap() {
  const modalIds = [
    'exportModal',
    'settingsModal',
    'shortcutsModal',
    'goToPageModal',
    'insertPageModal',
    'signatureModal',
    'confirmCloseModal',
    'passwordModal',
    'mergeModal',
    'mergePdfStudioModal',
    'imagesToPdfStudioModal',
    'pageToolsStudioModal',
    'confirmDeletePageModal',
    'cmdPaletteModal',
    'onboardingTour',
  ];

  // Modals that resolve pending promises or run custom cleanup on their own
  // backdrop listeners must not be hidden blindly from here.
  const selfManagedBackdrop = new Set([
    'confirmCloseModal',
    'passwordModal',
    'confirmDeletePageModal',
    'onboardingTour',
  ]);

  /** @type {HTMLElement | null} */
  let lastNonModalFocus = null;
  document.addEventListener('focusin', e => {
    const target = /** @type {HTMLElement | null} */ (e.target);
    if (target && (!target.closest || !target.closest('.modal-overlay, #onboardingTour'))) {
      lastNonModalFocus = target;
    }
  }, true);

  modalIds.forEach(id => {
    const modal = $(id);
    if (!modal) return;

    // Backdrop click listener closes dialog
    if (!selfManagedBackdrop.has(id)) {
      modal.addEventListener('click', e => {
        if (e.target === modal) {
          if (id === 'mergeModal') {
            const cancelBtn = $('btnCancelMerge') || $('btnCloseMergeModal');
            if (cancelBtn) {
              cancelBtn.click();
              return;
            }
          }
          modal.classList.add('hidden');
        }
      });
    }

    // Tab key trapping within modal container
    modal.addEventListener('keydown', e => {
      if (e.key !== 'Tab') return;
      const focusables = getFocusableElements(modal);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = /** @type {HTMLElement} */ (focusables[0]);
      const last = /** @type {HTMLElement} */ (focusables[focusables.length - 1]);

      if (e.shiftKey) {
        if (document.activeElement === first || !modal.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (document.activeElement === last || !modal.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    });

    // Track open/close transitions to capture opener focus, set initial focus, and restore on close
    if (typeof MutationObserver !== 'undefined') {
      let wasOpen = !modal.classList.contains('hidden');
      /** @type {HTMLElement | null} */
      let openerEl = null;

      const observer = new MutationObserver(mutations => {
        for (const m of mutations) {
          if (m.type === 'attributes' && m.attributeName === 'class') {
            const isOpen = !modal.classList.contains('hidden');
            if (isOpen === wasOpen) continue;
            wasOpen = isOpen;
            if (isOpen) {
              const active = /** @type {HTMLElement | null} */ (document.activeElement);
              if (active && active !== document.body && !modal.contains(active)) {
                openerEl = active;
              } else if (lastNonModalFocus && lastNonModalFocus.isConnected && !modal.contains(lastNonModalFocus)) {
                openerEl = lastNonModalFocus;
              } else {
                openerEl = null;
              }
              setTimeout(() => {
                if (!modal.classList.contains('hidden') && !modal.contains(document.activeElement)) {
                  const auto = /** @type {HTMLElement | null} */ (modal.querySelector('[autofocus]'));
                  if (auto && typeof auto.focus === 'function') {
                    auto.focus();
                  } else {
                    const focusables = getFocusableElements(modal);
                    if (focusables.length > 0) /** @type {HTMLElement} */ (focusables[0]).focus();
                  }
                }
              }, 10);
            } else {
              const target = openerEl;
              openerEl = null;
              if (target && target.isConnected && typeof target.focus === 'function') {
                setTimeout(() => {
                  if (
                    target.isConnected &&
                    !document.querySelector('.modal-overlay:not(.hidden), #onboardingTour:not(.hidden)')
                  ) {
                    try { target.focus(); } catch (_) {}
                  }
                }, 0);
              }
            }
          }
        }
      });
      observer.observe(modal, { attributes: true, attributeFilter: ['class'] });
    }
  });
}
