import type { CursorState } from '../types.js';

export const CURSOR_HOST_ID = '__cbh_cursor_root__';

/**
 * Built-in cursor themes: 30 named themes + custom #rrggbb hex support.
 * Each theme maps to an [r, g, b] tuple (0-255).
 */
export const CURSOR_THEMES: Record<string, [number, number, number]> = {
  'apricot-peach': [255, 183, 111],
  'cadet-teal': [94, 156, 157],
  'chartreuse-lime': [164, 229, 51],
  'cobalt-blue': [38, 95, 234],
  'coral-rose': [252, 108, 131],
  'cornflower-blue': [98, 164, 248],
  'crimson-berry': [226, 26, 72],
  'crisp-white': [255, 255, 255],
  'deep-emerald': [17, 182, 126],
  'dusty-rose': [218, 165, 178],
  'glacial-cyan': [35, 209, 236],
  'lemon-canary': [254, 221, 66],
  'magenta-pink': [237, 70, 151],
  'marigold-amber': [245, 156, 10],
  'olive-khaki': [156, 152, 88],
  'orchid-fuchsia': [232, 119, 250],
  'pastel-lavender': [197, 181, 252],
  'royal-violet': [124, 56, 240],
  'sage-green': [129, 168, 137],
  'sakura-blush': [251, 205, 231],
  'sand-beige': [230, 210, 177],
  'scarlet-red': [239, 66, 68],
  'seafoam-ice': [165, 241, 205],
  'seafoam-mint': [50, 208, 149],
  'silver-ash': [160, 160, 168],
  'sky-blue': [125, 209, 248],
  'steel-blue': [96, 128, 181],
  'tangerine-orange': [250, 112, 22],
  'toasted-caramel': [194, 131, 77],
  'turquoise-teal': [21, 180, 160],
  // 'one' is a special gradient theme (handled separately in buildCursorOverlayScript)
  // Using a representative RGB for theme resolution fallback
  'one': [121, 144, 249],
};

/** Default theme name: ONE's signature gradient. */
export const DEFAULT_THEME = 'one';

/** Gradient stops for the `one` theme (top -> bottom). */
export interface OneGradientStop {
  offset: string;
  color: string;
}

export const ONE_GRADIENT_STOPS: OneGradientStop[] = [
  { offset: '0%', color: '#7990f9' },
  { offset: '50%', color: '#8981f6' },
  { offset: '100%', color: '#f18798' },
];

/** Representative RGB for `one` (gradient top); used for border/glow fallbacks where a solid is needed. */
export const ONE_RGB: [number, number, number] = [121, 144, 249];

/** Violet mid-stop of the `one` gradient; drives the main ambient glow. */
export const ONE_GLOW_RGBA = '137, 129, 246';

/**
 * Fully resolved theme used by the injected in-page overlay.
 * `gradientFill` (the unit-gradient SVG fill) is set only for `one`; null otherwise.
 */
export interface CursorThemeSpec {
  name: string;
  isOne: boolean;
  /** Gradient fill (`url(#cbh-one-grad)`) when isOne; null otherwise (solid `rgb(var(--cbh-rgb))` path fill). */
  gradientFill: 'url(#cbh-one-grad)' | null;
  /** Representative solid rgb used by CSS custom property --cbh-rgb. */
  rgb: [number, number, number];
}

/** Resolve any theme string (name or #rrggbb hex) to a full overlay spec. Unknown -> `one`. */
export function resolveCursorThemeSpec(theme: string): CursorThemeSpec {
  const trimmed = theme.trim();
  if (trimmed === 'one') {
    return {
      name: 'one',
      isOne: true,
      gradientFill: 'url(#cbh-one-grad)',
      rgb: ONE_RGB,
    };
  }
  const rgb = resolveThemeRgb(trimmed);
  return { name: trimmed, isOne: false, gradientFill: null, rgb };
}

/**
 * Resolve a theme (name or #rrggbb hex) to an [r, g, b] tuple.
 * Returns the default (`one`) representative RGB if unknown.
 */
export function resolveThemeRgb(theme: string): [number, number, number] {
  const trimmed = theme.trim();
  // Custom #rrggbb hex
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    const r = parseInt(trimmed.slice(1, 3), 16);
    const g = parseInt(trimmed.slice(3, 5), 16);
    const b = parseInt(trimmed.slice(5, 7), 16);
    return [r, g, b];
  }
  // Named theme (includes 'one' mid/top representative)
  if (CURSOR_THEMES[trimmed]) {
    return CURSOR_THEMES[trimmed];
  }
  // Fallback
  return CURSOR_THEMES[DEFAULT_THEME];
}

/**
 * Generates the self-contained browser script that renders an isolated, inert,
 * themable cursor overlay inside Chrome/Chromium pages.
 *
 * - Mounted in a closed Shadow DOM so page CSS never leaks in or out.
 * - Marked aria-hidden="true" and pointer-events: none so it never intercepts clicks
 *   or pollutes accessibility snapshots.
 * - Tracks real trusted mouse events in capture phase AND accepts direct sync updates
 *   from the CDP driver (preserving position seamlessly across page navigations).
 * - Theme color injected via CSS custom property --cbh-rgb.
 */
export function buildCursorOverlayScript(initialState: CursorState, theme: string = DEFAULT_THEME): string {
  const initialJson = JSON.stringify(initialState);
  const spec = resolveCursorThemeSpec(theme);
  const [r, g, b] = spec.rgb;
  const themeRgbString = `${r}, ${g}, ${b}`;
  /**
   * Serialize the theme for the in-page `setTheme` live switch.
   * `one` goes as the literal name (gradient needs it); solid themes go as the
   * resolved "r, g, b" string — the in-page overlay does not carry the name table.
   */
  const themeArgString = spec.isOne ? 'one' : themeRgbString;

  return `(() => {
  const HOST_ID = ${JSON.stringify(CURSOR_HOST_ID)};
  const INITIAL = ${initialJson};
  const THEME_RGB = "${themeRgbString}";
  const THEME_ARG = ${JSON.stringify(themeArgString)};

  if (window.__cbhCursorInstalled && window.__cbhCursor) {
    window.__cbhCursor.setState(INITIAL);
    window.__cbhCursor.setTheme(THEME_ARG);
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
    themeRgb: THEME_RGB,
  };

  let host = null;
  let shadow = null;
  let pointerEl = null;
  let badgeEl = null;
  let rippleLayer = null;
  let badgeTimer = null;
  let viewportBorderEl = null;
  let viewportNotchEl = null;
  let notchDotEl = null;
  let notchTextEl = null;
  // Live-switchable theme: starts from the server-side spec, may be replaced via setTheme().
  let themeSpec = { name: THEME_ARG, rgb: THEME_RGB, isOne: THEME_ARG === 'one' };
  let themeName = THEME_ARG;

  function isOneTheme() { return themeName === 'one'; }

  /** Apply the current theme to the host: --cbh-rgb + gradient/solid path fills + border/notch classes. */
  function applyTheme() {
    if (!host) return;
    host.style.setProperty('--cbh-rgb', themeSpec.rgb);
    host.classList.toggle('cbh-one', isOneTheme());
    const fill = isOneTheme() ? 'url(#cbh-one-grad)' : 'rgb(var(--cbh-rgb))';
    if (pointerEl) {
      const paths = pointerEl.querySelectorAll('path');
      // Only the leading (cursor arrow) and mascot dome paths recolor; rect eyes stay #0b0d12.
      paths.forEach((p) => {
        if (p.closest('.cbh-mascot') && p.tagName.toLowerCase() === 'rect') return;
        p.setAttribute('fill', fill);
      });
    }
  }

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
        /* Solid cursor: soft ambient glow + subtle ground shadow, no outline, no dark center */
        filter: drop-shadow(0 0 8px rgba(var(--cbh-rgb), 0.45)) drop-shadow(0 2px 6px rgba(0, 0, 0, 0.35));
      }
      :host(.cbh-one) .cbh-arrow {
        /* ONE: violet-coral ambient glow */
        filter: drop-shadow(0 0 8px rgba(137, 129, 246, 0.5)) drop-shadow(0 0 12px rgba(241, 135, 152, 0.25)) drop-shadow(0 2px 5px rgba(0, 0, 0, 0.35));
      }
      .cbh-cursor-wrap .cbh-arrow path {
        stroke: none;
        fill: rgb(var(--cbh-rgb));
      }
      :host(.cbh-one) .cbh-cursor-wrap .cbh-arrow path {
        fill: url(#cbh-one-grad);
      }
      .cbh-cursor-wrap.pressed .cbh-arrow {
        transform: scale(0.84);
        filter: drop-shadow(0 0 10px rgba(var(--cbh-rgb), 0.6)) drop-shadow(0 1px 4px rgba(0, 0, 0, 0.4));
      }
      :host(.cbh-one) .cbh-cursor-wrap.pressed .cbh-arrow {
        filter: drop-shadow(0 0 10px rgba(137, 129, 246, 0.65)) drop-shadow(0 0 14px rgba(241, 135, 152, 0.35)) drop-shadow(0 1px 4px rgba(0, 0, 0, 0.4));
      }
      .cbh-cursor-wrap.typing .cbh-arrow,
      .cbh-cursor-wrap.dragging .cbh-arrow {
        filter: drop-shadow(0 0 8px rgba(var(--cbh-rgb), 0.45)) drop-shadow(0 2px 6px rgba(0, 0, 0, 0.35));
      }
      :host(.cbh-one) .cbh-cursor-wrap.typing .cbh-arrow,
      :host(.cbh-one) .cbh-cursor-wrap.dragging .cbh-arrow {
        filter: drop-shadow(0 0 8px rgba(137, 129, 246, 0.5)) drop-shadow(0 0 12px rgba(241, 135, 152, 0.25)) drop-shadow(0 2px 5px rgba(0, 0, 0, 0.35));
      }
      /* ONE gumdrop dome mascot buddy next to cursor tail */
      .cbh-mascot {
        position: absolute;
        left: 20px;
        top: 24px;
        width: 19px;
        height: 15px;
        pointer-events: none;
        filter: drop-shadow(0 0 6px rgba(var(--cbh-rgb), 0.6)) drop-shadow(0 2px 4px rgba(0, 0, 0, 0.35));
      }
      :host(.cbh-one) .cbh-mascot {
        filter: drop-shadow(0 0 8px rgba(137, 129, 246, 0.5)) drop-shadow(0 0 12px rgba(241, 135, 152, 0.25)) drop-shadow(0 2px 5px rgba(0, 0, 0, 0.35));
      }
      .cbh-cursor-wrap.pressed .cbh-mascot {
        transform: scale(0.88);
      }
      .cbh-mascot path {
        stroke: none;
        fill: rgb(var(--cbh-rgb));
      }
      :host(.cbh-one) .cbh-mascot path {
        fill: url(#cbh-one-grad);
      }
      .cbh-mascot rect {
        fill: #0b0d12;
      }
      .cbh-badge {
        position: absolute;
        left: 22px;
        top: 22px;
        padding: 3px 8px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.88);
        border: 1px solid rgba(var(--cbh-rgb), 0.65);
        color: #e0f2fe;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 11px;
        font-weight: 500;
        line-height: 1.25;
        letter-spacing: 0.01em;
        white-space: nowrap;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35), 0 0 10px rgba(var(--cbh-rgb), 0.25);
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
        border: 2px solid rgba(var(--cbh-rgb), 0.95);
        background: rgba(var(--cbh-rgb), 0.22);
        box-shadow: 0 0 12px rgba(var(--cbh-rgb), 0.8);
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
      /* Viewport border with glowing corners & edges */
      .cbh-viewport-border {
        position: fixed;
        inset: 0;
        border: 1.5px solid rgba(var(--cbh-rgb), 0.72);
        border-radius: 14px;
        pointer-events: none;
        box-shadow:
          0 0 0 1px rgba(var(--cbh-rgb), 0.18) inset,
          0 0 24px 4px rgba(var(--cbh-rgb), 0.45) inset,
          0 0 32px 8px rgba(var(--cbh-rgb), 0.28);
        opacity: 0;
        transition: opacity 220ms ease;
        /* Corner bloom via pseudo-elements */
      }
      .cbh-viewport-border::before,
      .cbh-viewport-border::after {
        content: '';
        position: absolute;
        width: 48px;
        height: 48px;
        border-radius: 50%;
        background: radial-gradient(circle at center, rgba(var(--cbh-rgb), 0.55) 0%, rgba(var(--cbh-rgb), 0) 70%);
        pointer-events: none;
      }
      .cbh-viewport-border::before {
        top: -24px;
        left: -24px;
      }
      .cbh-viewport-border::after {
        bottom: -24px;
        right: -24px;
      }
      :host(.cbh-one) .cbh-viewport-border {
        /* ONE: periwinkle -> violet -> coral blend, top corners/edges cool, bottom warm */
        border-color: transparent;
        background:
          linear-gradient(to bottom, rgba(121, 144, 249, 0.55), rgba(137, 129, 246, 0.5) 50%, rgba(241, 135, 152, 0.5)) border-box;
        -webkit-mask: linear-gradient(#fff 0 0) padding-box, linear-gradient(#fff 0 0);
        -webkit-mask-composite: xor;
        mask-composite: exclude;
        box-shadow:
          0 0 0 1px rgba(121, 144, 249, 0.18) inset,
          0 0 24px 4px rgba(137, 129, 246, 0.28) inset,
          0 0 32px 8px rgba(241, 135, 152, 0.18);
      }
      :host(.cbh-one) .cbh-viewport-border::before {
        background: radial-gradient(circle at center, rgba(121, 144, 249, 0.55) 0%, rgba(121, 144, 249, 0) 70%);
      }
      :host(.cbh-one) .cbh-viewport-border::after {
        background: radial-gradient(circle at center, rgba(241, 135, 152, 0.5) 0%, rgba(241, 135, 152, 0) 70%);
      }
      :host(.cbh-one) .cbh-viewport-border.pulse {
        animation: cbh-border-pulse-one 2.8s ease-in-out infinite;
      }
      @keyframes cbh-border-pulse-one {
        0%, 100% {
          box-shadow:
            0 0 0 1px rgba(121, 144, 249, 0.18) inset,
            0 0 24px 4px rgba(137, 129, 246, 0.28) inset,
            0 0 32px 8px rgba(241, 135, 152, 0.18);
        }
        50% {
          box-shadow:
            0 0 0 1px rgba(121, 144, 249, 0.35) inset,
            0 0 36px 8px rgba(137, 129, 246, 0.45) inset,
            0 0 48px 16px rgba(241, 135, 152, 0.3);
        }
      }
      .cbh-viewport-border.show {
        opacity: 1;
      }
      .cbh-viewport-border.pulse {
        animation: cbh-border-pulse 2.8s ease-in-out infinite;
      }
      @keyframes cbh-border-pulse {
        0%, 100% {
          box-shadow:
            0 0 0 1px rgba(var(--cbh-rgb), 0.18) inset,
            0 0 24px 4px rgba(var(--cbh-rgb), 0.45) inset,
            0 0 32px 8px rgba(var(--cbh-rgb), 0.28);
          border-color: rgba(var(--cbh-rgb), 0.72);
        }
        50% {
          box-shadow:
            0 0 0 1px rgba(var(--cbh-rgb), 0.35) inset,
            0 0 36px 8px rgba(var(--cbh-rgb), 0.65) inset,
            0 0 48px 16px rgba(var(--cbh-rgb), 0.42);
          border-color: rgba(var(--cbh-rgb), 0.95);
        }
      }
      /* Top-center notch pill */
      .cbh-viewport-notch {
        position: fixed;
        top: 10px;
        left: 50%;
        transform: translateX(-50%) translateY(-8px);
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 14px;
        border-radius: 0 0 14px 14px;
        border: 1.5px solid rgba(var(--cbh-rgb), 0.72);
        background: rgba(15, 23, 42, 0.92);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        box-shadow:
          0 4px 20px rgba(0, 0, 0, 0.45),
          0 0 18px rgba(var(--cbh-rgb), 0.35),
          inset 0 0 0 1px rgba(var(--cbh-rgb), 0.12);
        pointer-events: none;
        opacity: 0;
        transition: opacity 220ms ease, transform 220ms ease;
        z-index: 1;
      }
      :host(.cbh-one) .cbh-viewport-notch {
        border-color: rgba(137, 129, 246, 0.72);
        box-shadow:
          0 4px 20px rgba(0, 0, 0, 0.45),
          0 0 18px rgba(137, 129, 246, 0.35),
          0 0 22px rgba(241, 135, 152, 0.18),
          inset 0 0 0 1px rgba(137, 129, 246, 0.12);
      }
      .cbh-viewport-notch.show {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
      .cbh-notch-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: rgb(var(--cbh-rgb));
        box-shadow: 0 0 8px rgba(var(--cbh-rgb), 0.9), 0 0 16px rgba(var(--cbh-rgb), 0.5);
        animation: cbh-dot-pulse 1.6s ease-in-out infinite;
      }
      :host(.cbh-one) .cbh-notch-dot {
        background: linear-gradient(135deg, #7990f9 0%, #8981f6 50%, #f18798 100%);
        box-shadow: 0 0 8px rgba(137, 129, 246, 0.9), 0 0 16px rgba(241, 135, 152, 0.5);
      }
      @keyframes cbh-dot-pulse {
        0%, 100% { opacity: 0.6; transform: scale(1); }
        50% { opacity: 1; transform: scale(1.15); }
      }
      .cbh-notch-text {
        color: #e0f2fe;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 11px;
        font-weight: 500;
        letter-spacing: 0.02em;
        white-space: nowrap;
        text-shadow: 0 0 8px rgba(var(--cbh-rgb), 0.4);
      }
    \`;

    rippleLayer = document.createElement('div');
    rippleLayer.className = 'cbh-layer';

    // Viewport border with glowing corners & edges
    viewportBorderEl = document.createElement('div');
    viewportBorderEl.className = 'cbh-viewport-border';

    // Top-center notch pill
    viewportNotchEl = document.createElement('div');
    viewportNotchEl.className = 'cbh-viewport-notch';
    notchDotEl = document.createElement('div');
    notchDotEl.className = 'cbh-notch-dot';
    notchTextEl = document.createElement('span');
    notchTextEl.className = 'cbh-notch-text';
    notchTextEl.textContent = 'Agent active';
    viewportNotchEl.appendChild(notchDotEl);
    viewportNotchEl.appendChild(notchTextEl);

    pointerEl = document.createElement('div');
    pointerEl.className = 'cbh-cursor-wrap';

    // Arrow tip sits at (2, 2) inside viewBox so translate3d(x - 2, y - 2, 0) aligns tip precisely
    // Single solid-filled path for the cursor arrow, plus ONE gumdrop dome mascot buddy.
    // one: url(#cbh-one-grad) on both paths; solid themes: rgb(var(--cbh-rgb)). Class toggles handle live switches.
    const fillAttr = isOneTheme() ? 'url(#cbh-one-grad)' : 'rgb(var(--cbh-rgb))';
    pointerEl.innerHTML = \`
      <svg class="cbh-arrow" viewBox="0 0 26 30" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="cbh-one-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#7990f9" />
            <stop offset="50%" stop-color="#8981f6" />
            <stop offset="100%" stop-color="#f18798" />
          </linearGradient>
        </defs>
        <path
          d="M2.5 2.5L2.5 23.5L7.9 18.4L12.1 26.8L15.4 25.1L11.3 16.8L18.8 16.8L2.5 2.5Z"
          fill="\${fillAttr}"
        />
      </svg>
      <svg class="cbh-mascot" viewBox="0 0 32 26" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="cbh-one-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#7990f9" />
            <stop offset="50%" stop-color="#8981f6" />
            <stop offset="100%" stop-color="#f18798" />
          </linearGradient>
        </defs>
        <path
          d="M 16 2 C 24.5 2 30 10.5 30 18 C 30 23.2 26 24.5 16 24.5 C 6 24.5 2 23.2 2 18 C 2 10.5 7.5 2 16 2 Z"
          fill="\${fillAttr}"
        />
        <rect x="10.2" y="10.5" width="3.1" height="4.8" rx="1.55" fill="#0b0d12" />
        <rect x="18.7" y="10.5" width="3.1" height="4.8" rx="1.55" fill="#0b0d12" />
      </svg>
    \`;

    badgeEl = document.createElement('div');
    badgeEl.className = 'cbh-badge';
    pointerEl.appendChild(badgeEl);

    rippleLayer.appendChild(pointerEl);
    shadow.appendChild(style);
    shadow.appendChild(rippleLayer);
    shadow.appendChild(viewportBorderEl);
    shadow.appendChild(viewportNotchEl);
    rootTarget.appendChild(host);

    // Apply theme (sets --cbh-rgb + .cbh-one class + initial path fills)
    applyTheme();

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

    // Viewport border & notch visibility follows state.visible
    const isActive = state.visible && (state.mode !== 'idle' || state.label);
    if (viewportBorderEl) {
      viewportBorderEl.classList.toggle('show', state.visible);
      viewportBorderEl.classList.toggle('pulse', isActive);
    }
    if (viewportNotchEl) {
      viewportNotchEl.classList.toggle('show', isActive);
      if (isActive) {
        notchTextEl.textContent = state.label || 'Agent active';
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
    setTheme(theme) {
      // Accepts 'one', a solid theme name, #rrggbb, or anlegacy "r, g, b" string.
      if (typeof theme !== 'string') return;
      ensureMounted();
      const trimmed = theme.trim();
      if (trimmed === 'one') {
        themeName = 'one';
        themeSpec = { name: 'one', rgb: '121, 144, 249', isOne: true };
        state.themeRgb = themeSpec.rgb;
        applyTheme();
        return;
      }
      // #rrggbb -> "r, g, b"
      const hexMatch = /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : null;
      if (hexMatch) {
        const r = parseInt(trimmed.slice(1, 3), 16);
        const g = parseInt(trimmed.slice(3, 5), 16);
        const b = parseInt(trimmed.slice(5, 7), 16);
        themeName = trimmed;
        themeSpec = { name: trimmed, rgb: r + ', ' + g + ', ' + b, isOne: false };
        state.themeRgb = themeSpec.rgb;
        applyTheme();
        return;
      }
      // Named solid themes are resolved server-side; in-page we get an "r, g, b" string.
      if (/^\\d{1,3},\\s*\\d{1,3},\\s*\\d{1,3}$/.test(trimmed)) {
        themeName = 'solid';
        themeSpec = { name: 'solid', rgb: trimmed, isOne: false };
        state.themeRgb = trimmed;
        applyTheme();
        return;
      }
      // Unknown or named-solid string: KEEP the current color.
      // Re-injection may pass a theme name (e.g. sage-green) that this page
      // context cannot resolve; flipping to the one-blue here is the bug.
      // Server-side callers send an r,g,b string for solids (handled above).
    },
    getTheme() {
      return { theme: themeName, rgb: themeSpec.rgb, isOne: isOneTheme() };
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
