import type { CursorState } from '../types.js';

export const CURSOR_HOST_ID = '__cbh_cursor_root__';

/**
 * Generates the self-contained browser script that renders an isolated, inert,
 * glowing human-like cursor overlay inside Chrome/Chromium pages.
 *
 * - Mounted in a closed Shadow DOM so page CSS never leaks in or out.
 * - Marked aria-hidden="true" and pointer-events: none so it never intercepts clicks
 *   or pollutes accessibility snapshots.
 * - Tracks real trusted mouse events in capture phase AND accepts direct sync updates
 *   from the CDP driver (preserving position seamlessly across page navigations).
 */
export function buildCursorOverlayScript(initialState: CursorState): string {
  const initialJson = JSON.stringify(initialState);

  return `(() => {
  const HOST_ID = ${JSON.stringify(CURSOR_HOST_ID)};
  const INITIAL = ${initialJson};

  if (window.__cbhCursorInstalled && window.__cbhCursor) {
    window.__cbhCursor.setState(INITIAL);
    return;
  }
  window.__cbhCursorInstalled = true;

  const state = {
    x: Number.isFinite(INITIAL.x) ? INITIAL.x : 120,
    y: Number.isFinite(INITIAL.y) ? INITIAL.y : 120,
    visible: INITIAL.visible !== false,
    mode: INITIAL.mode || 'idle',
    label: INITIAL.label || '',
    pressed: false,
  };

  let host = null;
  let shadow = null;
  let pointerEl = null;
  let badgeEl = null;
  let rippleLayer = null;
  let badgeTimer = null;

  function ensureMounted() {
    const rootTarget = document.documentElement || document.body;
    if (!rootTarget) return false;

    if (host && host.isConnected) {
      return true;
    }

    const existing = document.getElementById(HOST_ID);
    if (existing) {
      existing.remove();
    }

    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('role', 'presentation');
    host.style.cssText = [
      'position: fixed !important',
      'inset: 0 !important',
      'width: 100vw !important',
      'height: 100vh !important',
      'pointer-events: none !important',
      'user-select: none !important',
      'z-index: 2147483647 !important',
      'overflow: hidden !important',
      'margin: 0 !important',
      'padding: 0 !important',
      'border: 0 !important',
      'background: transparent !important',
    ].join(';');

    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = \`
      :host {
        all: initial;
      }
      .cbh-layer {
        position: fixed;
        inset: 0;
        pointer-events: none;
        overflow: hidden;
      }
      .cbh-cursor-wrap {
        position: fixed;
        left: 0;
        top: 0;
        will-change: transform, opacity;
        pointer-events: none;
        transition: opacity 140ms ease;
      }
      .cbh-arrow {
        display: block;
        width: 26px;
        height: 30px;
        transform-origin: 3px 3px;
        transition: transform 70ms cubic-bezier(0.22, 1, 0.36, 1), filter 120ms ease;
        filter:
          drop-shadow(0 0 6px rgba(56, 189, 248, 0.95))
          drop-shadow(0 0 14px rgba(37, 99, 235, 0.72))
          drop-shadow(0 2px 5px rgba(0, 0, 0, 0.65));
      }
      .cbh-cursor-wrap.pressed .cbh-arrow {
        transform: scale(0.84);
        filter:
          drop-shadow(0 0 10px rgba(96, 165, 250, 1))
          drop-shadow(0 0 20px rgba(56, 189, 248, 0.95))
          drop-shadow(0 1px 3px rgba(0, 0, 0, 0.8));
      }
      .cbh-cursor-wrap.typing .cbh-arrow,
      .cbh-cursor-wrap.dragging .cbh-arrow {
        filter:
          drop-shadow(0 0 8px rgba(34, 211, 238, 1))
          drop-shadow(0 0 18px rgba(59, 130, 246, 0.8))
          drop-shadow(0 2px 5px rgba(0, 0, 0, 0.65));
      }
      .cbh-badge {
        position: absolute;
        left: 22px;
        top: 22px;
        padding: 3px 8px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.88);
        border: 1px solid rgba(56, 189, 248, 0.65);
        color: #e0f2fe;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 11px;
        font-weight: 500;
        line-height: 1.25;
        letter-spacing: 0.01em;
        white-space: nowrap;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35), 0 0 10px rgba(56, 189, 248, 0.25);
        opacity: 0;
        transform: translateY(-2px);
        transition: opacity 120ms ease, transform 120ms ease;
      }
      .cbh-badge.show {
        opacity: 1;
        transform: translateY(0);
      }
      .cbh-ripple {
        position: fixed;
        width: 14px;
        height: 14px;
        margin-left: -7px;
        margin-top: -7px;
        border-radius: 999px;
        border: 2px solid rgba(56, 189, 248, 0.95);
        background: rgba(56, 189, 248, 0.22);
        box-shadow: 0 0 12px rgba(56, 189, 248, 0.8);
        pointer-events: none;
        animation: cbh-ripple-anim 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
      }
      @keyframes cbh-ripple-anim {
        0% {
          transform: scale(0.55);
          opacity: 0.95;
        }
        100% {
          transform: scale(2.85);
          opacity: 0;
        }
      }
    \`;

    rippleLayer = document.createElement('div');
    rippleLayer.className = 'cbh-layer';

    pointerEl = document.createElement('div');
    pointerEl.className = 'cbh-cursor-wrap';

    // Arrow tip sits at (2, 2) inside viewBox so translate3d(x - 2, y - 2, 0) aligns tip precisely
    pointerEl.innerHTML = \`
      <svg class="cbh-arrow" viewBox="0 0 26 30" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path
          d="M2.5 2.5L2.5 23.5L7.9 18.4L12.1 26.8L15.4 25.1L11.3 16.8L18.8 16.8L2.5 2.5Z"
          fill="#0f172a"
          stroke="#38bdf8"
          stroke-width="2"
          stroke-linejoin="round"
        />
        <path
          d="M4.2 5.4L4.2 20.1L8.1 16.4L12.2 24.4L13.6 23.7L9.5 15.6L15.3 15.6L4.2 5.4Z"
          fill="#1e293b"
        />
      </svg>
    \`;

    badgeEl = document.createElement('div');
    badgeEl.className = 'cbh-badge';
    pointerEl.appendChild(badgeEl);

    rippleLayer.appendChild(pointerEl);
    shadow.appendChild(style);
    shadow.appendChild(rippleLayer);
    rootTarget.appendChild(host);
    render();
    return true;
  }

  function render() {
    if (!pointerEl) return;
    const tx = Math.round(state.x * 10) / 10 - 2;
    const ty = Math.round(state.y * 10) / 10 - 2;
    pointerEl.style.transform = \`translate3d(\${tx}px, \${ty}px, 0)\`;
    pointerEl.style.opacity = state.visible ? '1' : '0';
    pointerEl.classList.toggle('pressed', Boolean(state.pressed));
    pointerEl.classList.toggle('typing', state.mode === 'typing');
    pointerEl.classList.toggle('dragging', state.mode === 'dragging');

    if (badgeEl) {
      if (state.label) {
        badgeEl.textContent = state.label;
        badgeEl.classList.add('show');
      } else {
        badgeEl.classList.remove('show');
      }
    }
  }

  function spawnRipple(x, y) {
    if (!ensureMounted() || !rippleLayer) return;
    const ring = document.createElement('div');
    ring.className = 'cbh-ripple';
    ring.style.left = x + 'px';
    ring.style.top = y + 'px';
    rippleLayer.appendChild(ring);
    setTimeout(() => ring.remove(), 500);
  }

  function setLabel(label, autoHideMs) {
    state.label = label || '';
    if (badgeTimer) {
      clearTimeout(badgeTimer);
      badgeTimer = null;
    }
    if (state.label && autoHideMs > 0) {
      badgeTimer = setTimeout(() => {
        state.label = '';
        render();
      }, autoHideMs);
    }
    render();
  }

  window.__cbhCursor = {
    moveTo(x, y) {
      state.x = x;
      state.y = y;
      state.visible = true;
      ensureMounted();
      render();
    },
    pulseClick(x, y, label) {
      if (typeof x === 'number' && typeof y === 'number') {
        state.x = x;
        state.y = y;
      }
      state.visible = true;
      state.pressed = true;
      ensureMounted();
      render();
      spawnRipple(state.x, state.y);
      if (label) setLabel(label, 900);
      setTimeout(() => {
        state.pressed = false;
        render();
      }, 90);
    },
    setState(next) {
      if (!next || typeof next !== 'object') return;
      if (typeof next.x === 'number') state.x = next.x;
      if (typeof next.y === 'number') state.y = next.y;
      if (typeof next.visible === 'boolean') state.visible = next.visible;
      if (typeof next.mode === 'string') state.mode = next.mode;
      if ('label' in next) {
        setLabel(next.label || '', next.mode === 'idle' ? 900 : 0);
      }
      ensureMounted();
      render();
    },
    getPosition() {
      return { x: state.x, y: state.y, visible: state.visible, mode: state.mode };
    },
  };

  // Follow real trusted CDP mouse events in capture phase so site handlers cannot block it
  window.addEventListener(
    'mousemove',
    (e) => {
      if (!e.isTrusted) return;
      state.x = e.clientX;
      state.y = e.clientY;
      state.visible = true;
      ensureMounted();
      render();
    },
    { capture: true, passive: true }
  );

  window.addEventListener(
    'mousedown',
    (e) => {
      if (!e.isTrusted) return;
      state.x = e.clientX;
      state.y = e.clientY;
      state.pressed = true;
      ensureMounted();
      render();
      spawnRipple(e.clientX, e.clientY);
    },
    { capture: true, passive: true }
  );

  window.addEventListener(
    'mouseup',
    (e) => {
      if (!e.isTrusted) return;
      state.x = e.clientX;
      state.y = e.clientY;
      state.pressed = false;
      ensureMounted();
      render();
    },
    { capture: true, passive: true }
  );

  if (!ensureMounted()) {
    const observer = new MutationObserver(() => {
      if (ensureMounted()) {
        observer.disconnect();
      }
    });
    observer.observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', () => ensureMounted(), { once: true });
  }
})();`;
}
