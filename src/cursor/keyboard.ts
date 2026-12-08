import type { CdpClient } from '../cdp/client.js';
import { createPrng } from './motion.js';

interface KeyDescriptor {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  shift?: boolean;
}

const SPECIAL_KEYS: Record<string, KeyDescriptor> = {
  enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  return: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  end: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
};

const MODIFIER_FLAGS: Record<string, { bit: number; key: string; code: string; vk: number }> = {
  alt: { bit: 1, key: 'Alt', code: 'AltLeft', vk: 18 },
  control: { bit: 2, key: 'Control', code: 'ControlLeft', vk: 17 },
  ctrl: { bit: 2, key: 'Control', code: 'ControlLeft', vk: 17 },
  meta: { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  cmd: { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  command: { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  shift: { bit: 8, key: 'Shift', code: 'ShiftLeft', vk: 16 },
};

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function resolveKeyDescriptor(token: string): KeyDescriptor {
  const lower = token.toLowerCase();
  if (SPECIAL_KEYS[lower]) {
    return SPECIAL_KEYS[lower];
  }
  const fMatch = /^f([1-9]|1[0-2])$/i.exec(token);
  if (fMatch) {
    const n = Number(fMatch[1]);
    return { key: `F${n}`, code: `F${n}`, windowsVirtualKeyCode: 111 + n };
  }
  if (token.length === 1) {
    const upper = token.toUpperCase();
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(token) ? `Digit${token}` : '';
    const vk = upper.charCodeAt(0);
    return {
      key: token,
      code,
      windowsVirtualKeyCode: vk,
      shift: token !== token.toLowerCase() && token === upper && /[A-Z]/.test(upper),
    };
  }
  return { key: token, code: token, windowsVirtualKeyCode: 0 };
}

/** Dispatches a single key or modifier combo (e.g. `Enter`, `Control+a`, `Shift+Tab`) via CDP. */
export async function pressHumanKey(
  cdp: CdpClient,
  sessionId: string,
  combo: string,
  speed = 1.0
): Promise<void> {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return;

  const mainToken = parts[parts.length - 1];
  const modTokens = parts.slice(0, -1).map((m) => m.toLowerCase());
  let modifiers = 0;
  const pressedMods: Array<{ key: string; code: string; vk: number; bit: number }> = [];

  for (const modName of modTokens) {
    const mod = MODIFIER_FLAGS[modName];
    if (!mod) continue;
    modifiers |= mod.bit;
    pressedMods.push(mod);
  }

  const desc = resolveKeyDescriptor(mainToken);
  if (desc.shift) {
    modifiers |= 8;
  }

  for (const mod of pressedMods) {
    await cdp.send(
      'Input.dispatchKeyEvent',
      {
        type: 'rawKeyDown',
        key: mod.key,
        code: mod.code,
        windowsVirtualKeyCode: mod.vk,
        modifiers,
      },
      sessionId
    );
  }

  const isPrintableChar = desc.key.length === 1 && (modifiers & ~8) === 0;
  await cdp.send(
    'Input.dispatchKeyEvent',
    {
      type: 'rawKeyDown',
      key: desc.key,
      code: desc.code || undefined,
      windowsVirtualKeyCode: desc.windowsVirtualKeyCode || undefined,
      modifiers,
    },
    sessionId
  );

  if (isPrintableChar || desc.key === 'Enter') {
    await cdp.send(
      'Input.dispatchKeyEvent',
      {
        type: 'char',
        text: desc.key === 'Enter' ? '\r' : desc.key,
        unmodifiedText: desc.key === 'Enter' ? '\r' : desc.key,
        key: desc.key,
        code: desc.code || undefined,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode || undefined,
        modifiers,
      },
      sessionId
    );
  }

  await sleep(Math.max(12, Math.round(28 / Math.max(0.25, speed))));

  await cdp.send(
    'Input.dispatchKeyEvent',
    {
      type: 'keyUp',
      key: desc.key,
      code: desc.code || undefined,
      windowsVirtualKeyCode: desc.windowsVirtualKeyCode || undefined,
      modifiers,
    },
    sessionId
  );

  for (const mod of pressedMods.reverse()) {
    await cdp.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key: mod.key,
        code: mod.code,
        windowsVirtualKeyCode: mod.vk,
        modifiers: 0,
      },
      sessionId
    );
  }
}

/** Types text character-by-character with realistic human inter-keystroke delays. */
export async function typeHumanText(
  cdp: CdpClient,
  sessionId: string,
  text: string,
  options: { speed?: number; seed?: number } = {}
): Promise<void> {
  const speed = Math.max(0.25, Math.min(4.0, options.speed ?? 1.0));
  const prng = createPrng(options.seed);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (ch === '\n') {
      await pressHumanKey(cdp, sessionId, 'Enter', speed);
    } else if (ch === '\t') {
      await pressHumanKey(cdp, sessionId, 'Tab', speed);
    } else {
      const upper = ch.toUpperCase();
      const isAsciiLetter = /^[A-Za-z]$/.test(ch);
      const isDigit = /^[0-9]$/.test(ch);
      const code = isAsciiLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : ch === ' ' ? 'Space' : undefined;
      const vk = ch === ' ' ? 32 : isAsciiLetter || isDigit ? upper.charCodeAt(0) : undefined;
      const modifiers = isAsciiLetter && ch === upper ? 8 : 0;

      if (code && vk) {
        await cdp.send(
          'Input.dispatchKeyEvent',
          {
            type: 'rawKeyDown',
            key: ch,
            code,
            windowsVirtualKeyCode: vk,
            modifiers,
          },
          sessionId
        );
      }

      await cdp.send(
        'Input.dispatchKeyEvent',
        {
          type: 'char',
          text: ch,
          unmodifiedText: ch,
          key: ch,
          code,
          windowsVirtualKeyCode: vk,
          modifiers,
        },
        sessionId
      );

      if (code && vk) {
        await cdp.send(
          'Input.dispatchKeyEvent',
          {
            type: 'keyUp',
            key: ch,
            code,
            windowsVirtualKeyCode: vk,
            modifiers,
          },
          sessionId
        );
      }
    }

    if (i < text.length - 1) {
      let delay = 16 + prng() * 24; // ~16-40ms crisp human burst
      if (ch === ' ' || /[.,!?@/:;-]/.test(ch)) {
        delay += 12 + prng() * 22;
      } else if (prng() < 0.06) {
        delay += 25 + prng() * 35; // occasional micro-hesitation
      }
      await sleep(Math.max(6, Math.round(delay / speed)));
    }
  }
}
