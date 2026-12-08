import type { CdpClient } from '../cdp/client.js';
import { CURSOR_HOST_ID } from '../cursor/overlay.js';
import type { Rect, SnapshotElement, SnapshotResult } from '../types.js';

interface AxValue {
  type?: string;
  value?: unknown;
}

interface AxProperty {
  name: string;
  value?: AxValue;
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  description?: AxValue;
  value?: AxValue;
  properties?: AxProperty[];
  backendDOMNodeId?: number;
}

export interface FrameSessionRef {
  targetId: string;
  sessionId: string;
  url: string;
}

interface RawDomSnapshotItem {
  key: string;
  role: string;
  name: string;
  value?: string;
  description?: string;
  rect: Rect;
  frameIndex?: number;
  focused?: boolean;
  checked?: boolean | 'mixed';
  disabled?: boolean;
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'slider',
  'spinbutton',
  'treeitem',
]);

const CONTEXT_ROLES = new Set(['heading']);

function getProp(node: AxNode, name: string): unknown {
  const prop = node.properties?.find((p) => p.name === name);
  return prop?.value?.value;
}

function asString(val?: AxValue): string {
  if (!val || val.value === undefined || val.value === null) return '';
  return String(val.value).replace(/\s+/g, ' ').trim();
}

async function collectVisualDomElements(
  cdp: CdpClient,
  sessionId: string,
  options: { includeContext?: boolean; maxItems: number }
): Promise<{ url: string; title: string; items: RawDomSnapshotItem[] }> {
  const res = await cdp.send<{
    result?: { value?: { url: string; title: string; items: RawDomSnapshotItem[] } };
  }>(
    'Runtime.evaluate',
    {
      expression: `(() => {
        const includeContext = ${JSON.stringify(Boolean(options.includeContext))};
        const maxItems = ${JSON.stringify(options.maxItems)};
        const storeSym = Symbol.for('cbh.snapshotElements');
        const store = new Map();
        globalThis[storeSym] = store;

        const selector = [
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'textarea',
          'select',
          '[role="button"]',
          '[role="link"]',
          '[role="textbox"]',
          '[role="searchbox"]',
          '[role="combobox"]',
          '[role="checkbox"]',
          '[role="radio"]',
          '[role="switch"]',
          '[role="tab"]',
          '[role="menuitem"]',
          '[role="option"]',
          '[contenteditable="true"]',
          '[draggable="true"]',
          ...(includeContext ? ['h1', 'h2', 'h3'] : [])
        ].join(', ');

        const records = [];
        const seenElements = new Set();

        const walkDoc = (doc, offX, offY, frameIndex) => {
          const view = doc.defaultView || window;
          const nodes = doc.querySelectorAll(selector);
          for (const el of nodes) {
            if (seenElements.has(el)) continue;
            seenElements.add(el);

            if (el.id === ${JSON.stringify(CURSOR_HOST_ID)} || el.closest('#' + ${JSON.stringify(CURSOR_HOST_ID)})) {
              continue;
            }
            if (el.closest('#__cbh_annotations__') || el.closest('#__cbh_highlight__') || el.closest('[aria-hidden="true"]')) {
              continue;
            }

            const style = view.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;

            const tag = el.tagName.toLowerCase();
            const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : '';
            const isFileInput = tag === 'input' && inputType === 'file';
            if (!isFileInput && parseFloat(style.opacity || '1') === 0) continue;

            const rects = el.getClientRects ? el.getClientRects() : [];
            const box = (rects.length > 0 && rects[0].width > 1 && rects[0].height > 1)
              ? rects[0]
              : el.getBoundingClientRect();
            if (!isFileInput && (box.width < 2 || box.height < 2)) continue;
            const vpWidth = view.innerWidth || 1366;
            if (!isFileInput && (box.right + offX <= 0 || box.left + offX >= vpWidth)) continue;

            const roleAttr = (el.getAttribute('role') || '').toLowerCase();
            let role = roleAttr;
            if (!role) {
              if (tag === 'a') role = 'link';
              else if (tag === 'button') role = 'button';
              else if (tag === 'select') role = 'combobox';
              else if (tag === 'textarea') role = 'textbox';
              else if (tag === 'h1' || tag === 'h2' || tag === 'h3') role = 'heading';
              else if (tag === 'input') {
                if (inputType === 'search') role = 'searchbox';
                else if (inputType === 'checkbox') role = 'checkbox';
                else if (inputType === 'radio') role = 'radio';
                else if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') role = 'button';
                else role = 'textbox';
              } else if (el.isContentEditable) {
                role = 'textbox';
              } else if (el.getAttribute('draggable') === 'true') {
                role = 'button';
              }
            }

            // Skip generic tiny icon links with zero text unless search/input
            const rawText = (
              el.getAttribute('aria-label') ||
              el.getAttribute('placeholder') ||
              el.getAttribute('title') ||
              el.innerText ||
              el.textContent ||
              el.getAttribute('alt') ||
              (el.querySelector && el.querySelector('img[alt]')?.getAttribute('alt')) ||
              ''
            ).replace(/\\s+/g, ' ').trim();

            const name = rawText.slice(0, 140);
            if (!name && role !== 'textbox' && role !== 'searchbox' && role !== 'combobox' && !isFileInput) {
              continue;
            }

            // De-noise repetitive sponsored feedback buttons on shopping sites
            if (/^leave feedback on sponsored/i.test(name)) continue;

            const value =
              tag === 'input' || tag === 'textarea' || tag === 'select'
                ? String(el.value ?? '').slice(0, 80)
                : undefined;

            const description =
              el.getAttribute('placeholder') && el.getAttribute('placeholder') !== name
                ? String(el.getAttribute('placeholder')).slice(0, 80)
                : undefined;

            const absX = Math.round((box.left + offX) * 10) / 10;
            const absY = Math.round((box.top + offY) * 10) / 10;
            const isFooter = Boolean(el.closest('footer, [role="contentinfo"], #navFooter'));
            const isHeaderSearch = role === 'searchbox' || (role === 'textbox' && /search/i.test(name + ' ' + (description || '')));
            const inMainViewport = absY >= -40 && absY <= (window.innerHeight || 850) * 1.8;

            const checked =
              tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')
                ? el.checked
                : el.getAttribute('aria-checked') === 'true'
                  ? true
                  : el.getAttribute('aria-checked') === 'false'
                    ? false
                    : undefined;

            const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
            const focused = doc.activeElement === el;

            records.push({
              el,
              role,
              name,
              value: value || undefined,
              description,
              rect: { x: absX, y: absY, width: Math.round(box.width), height: Math.round(box.height) },
              frameIndex,
              focused: focused || undefined,
              checked,
              disabled: disabled || undefined,
              isFooter,
              isHeaderSearch,
              inMainViewport,
            });
          }

          let fIdx = frameIndex ? frameIndex : 1;
          for (const fr of Array.from(doc.querySelectorAll('iframe'))) {
            try {
              if (!fr.contentDocument) continue;
              const fStyle = view.getComputedStyle(fr);
              if (fStyle.display === 'none' || fStyle.visibility === 'hidden') continue;
              const fRect = fr.getBoundingClientRect();
              if (fRect.width < 4 || fRect.height < 4) continue;
              walkDoc(fr.contentDocument, offX + fRect.left, offY + fRect.top, fIdx++);
            } catch {}
          }
        };

        walkDoc(document, 0, 0, undefined);

        // Visual reading order:
        // 0: Search inputs at top so searchbars are always @e1/@e2
        // 1: Non-footer elements inside/near viewport, sorted top-to-bottom then left-to-right
        // 2: Non-footer elements further down the page
        // 3: Footer links last
        records.sort((a, b) => {
          const tier = (r) => {
            if (r.isHeaderSearch && r.rect.y < 260) return 0;
            if (!r.isFooter && r.inMainViewport) return 1;
            if (!r.isFooter) return 2;
            return 3;
          };
          const ta = tier(a);
          const tb = tier(b);
          if (ta !== tb) return ta - tb;
          const rowA = Math.round(a.rect.y / 14);
          const rowB = Math.round(b.rect.y / 14);
          if (rowA !== rowB) return rowA - rowB;
          return a.rect.x - b.rect.x;
        });

        const limited = records.slice(0, maxItems);
        const items = [];
        for (let i = 0; i < limited.length; i++) {
          const rec = limited[i];
          const key = '@e' + (i + 1);
          store.set(key, rec.el);
          items.push({
            key,
            role: rec.role,
            name: rec.name,
            ...(rec.value !== undefined ? { value: rec.value } : {}),
            ...(rec.description ? { description: rec.description } : {}),
            rect: rec.rect,
            ...(rec.frameIndex !== undefined ? { frameIndex: rec.frameIndex } : {}),
            ...(rec.focused ? { focused: true } : {}),
            ...(rec.checked !== undefined ? { checked: rec.checked } : {}),
            ...(rec.disabled ? { disabled: true } : {}),
          });
        }

        return {
          url: location.href,
          title: document.title,
          items,
        };
      })()`,
      returnByValue: true,
    },
    sessionId
  );

  return (
    res.result?.value ?? {
      url: '',
      title: '',
      items: [],
    }
  );
}

async function collectOopifAxNodes(
  cdp: CdpClient,
  sessionId: string,
  options: { includeContext?: boolean; maxItems: number; frameIndex: number },
  startCounter: number
): Promise<{ items: SnapshotElement[]; lines: string[]; nextCounter: number }> {
  const axRes = await cdp.send<{ nodes?: AxNode[] }>('Accessibility.getFullAXTree', {}, sessionId);
  const nodes = axRes.nodes ?? [];
  const items: SnapshotElement[] = [];
  const lines: string[] = [];
  const seenBackendIds = new Set<number>();
  let refCounter = startCounter;

  for (const node of nodes) {
    if (items.length >= options.maxItems) break;
    if (node.ignored) continue;

    const role = asString(node.role).toLowerCase();
    const name = asString(node.name);
    const description = asString(node.description);
    const value = asString(node.value);

    if (name === CURSOR_HOST_ID || description === CURSOR_HOST_ID) continue;

    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isContext = options.includeContext && CONTEXT_ROLES.has(role);
    if (!isInteractive && !isContext) continue;
    if (!node.backendDOMNodeId || seenBackendIds.has(node.backendDOMNodeId)) continue;
    if (getProp(node, 'hidden') === true) continue;
    if (!name && !value && !description && role !== 'textbox' && role !== 'searchbox' && role !== 'combobox') {
      continue;
    }

    seenBackendIds.add(node.backendDOMNodeId);
    const ref = `@e${refCounter++}`;
    const focused = getProp(node, 'focused') === true;
    const disabled = getProp(node, 'disabled') === true;
    const checkedRaw = getProp(node, 'checked');
    const checked =
      checkedRaw === true || checkedRaw === 'true'
        ? true
        : checkedRaw === 'mixed'
          ? 'mixed'
          : checkedRaw === false || checkedRaw === 'false'
            ? false
            : undefined;

    items.push({
      ref,
      role,
      name,
      ...(value ? { value } : {}),
      ...(description ? { description } : {}),
      backendDOMNodeId: node.backendDOMNodeId,
      frameSessionId: sessionId,
      frameIndex: options.frameIndex,
      ...(focused ? { focused } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(disabled ? { disabled } : {}),
    });

    const flags: string[] = [`iframe:${options.frameIndex}`];
    if (value) flags.push(`value=${JSON.stringify(value)}`);
    if (focused) flags.push('focused');
    if (disabled) flags.push('disabled');
    if (checked !== undefined) flags.push(`checked=${String(checked)}`);
    const labelPart = name ? ` ${JSON.stringify(name)}` : '';
    lines.push(`${ref} [${role}]${labelPart} (${flags.join(', ')})`);
  }

  return { items, lines, nextCounter: refCounter };
}

/**
 * Extracts a fast, visual-ordered snapshot of interactive elements on the active Chrome page
 * (plus same-origin & out-of-process iframes), assigning `@e1`, `@e2`, ... refs.
 */
export async function captureAccessibilitySnapshot(
  cdp: CdpClient,
  sessionId: string,
  options: {
    includeContext?: boolean;
    maxItems?: number;
    iframeSessions?: FrameSessionRef[];
  } = {}
): Promise<SnapshotResult> {
  const maxItems = options.maxItems ?? 180;
  const domSnap = await collectVisualDomElements(cdp, sessionId, {
    includeContext: options.includeContext,
    maxItems,
  });

  const elements: SnapshotElement[] = [];
  const lines: string[] = [`URL: ${domSnap.url}`, `Title: ${domSnap.title}`];

  for (const item of domSnap.items) {
    const el: SnapshotElement = {
      ref: item.key,
      role: item.role,
      name: item.name,
      ...(item.value !== undefined ? { value: item.value } : {}),
      ...(item.description ? { description: item.description } : {}),
      backendDOMNodeId: 0,
      domRefKey: item.key,
      rect: item.rect,
      frameSessionId: sessionId,
      ...(item.frameIndex !== undefined ? { frameIndex: item.frameIndex } : {}),
      ...(item.focused ? { focused: true } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      ...(item.disabled ? { disabled: true } : {}),
    };
    elements.push(el);

    const flags: string[] = [];
    if (item.frameIndex !== undefined) flags.push(`iframe:${item.frameIndex}`);
    if (item.value) flags.push(`value=${JSON.stringify(item.value)}`);
    if (item.focused) flags.push('focused');
    if (item.disabled) flags.push('disabled');
    if (item.checked !== undefined) flags.push(`checked=${String(item.checked)}`);
    const labelPart = item.name ? ` ${JSON.stringify(item.name)}` : '';
    const extraPart = flags.length > 0 ? ` (${flags.join(', ')})` : '';
    lines.push(`${item.key} [${item.role}]${labelPart}${extraPart}`);
  }

  // Append elements from any cross-origin out-of-process iframe sessions
  let nextCounter = elements.length + 1;
  let oopifIdx =
    Math.max(0, ...elements.map((e) => e.frameIndex ?? 0)) + 1;
  const iframes = options.iframeSessions ?? [];
  for (const frame of iframes) {
    if (elements.length >= maxItems) break;
    try {
      const collected = await collectOopifAxNodes(
        cdp,
        frame.sessionId,
        {
          includeContext: options.includeContext,
          maxItems: maxItems - elements.length,
          frameIndex: oopifIdx,
        },
        nextCounter
      );
      if (collected.items.length > 0) {
        oopifIdx++;
        elements.push(...collected.items);
        lines.push(...collected.lines);
        nextCounter = collected.nextCounter;
      }
    } catch {
      // Ignore transient detached iframe
    }
  }

  return {
    url: domSnap.url,
    title: domSnap.title,
    elements,
    text: lines.join('\n'),
  };
}

/** Finds the best matching SnapshotElement by ref (`@e1`) or accessible name/value text. */
export function matchSnapshotElement(
  elements: SnapshotElement[],
  query: string
): SnapshotElement | null {
  const trimmed = query.trim();
  if (!trimmed) return null;

  if (/^@?e\d+$/i.test(trimmed)) {
    const normalizedRef = trimmed.startsWith('@') ? trimmed.toLowerCase() : `@${trimmed.toLowerCase()}`;
    return elements.find((e) => e.ref.toLowerCase() === normalizedRef) ?? null;
  }

  const lower = trimmed.toLowerCase();
  const candidates = elements.filter((e) => !e.disabled);

  const exact = candidates.find((e) => e.name.toLowerCase() === lower);
  if (exact) return exact;

  const prefix = candidates.find((e) => e.name.toLowerCase().startsWith(lower));
  if (prefix) return prefix;

  const contains = candidates.find(
    (e) =>
      e.name.toLowerCase().includes(lower) ||
      (e.description?.toLowerCase().includes(lower) ?? false) ||
      (e.value?.toLowerCase().includes(lower) ?? false)
  );
  if (contains) return contains;

  return null;
}

/** Finds the most likely primary search input on the current page. */
export function findSearchCandidateInSnapshot(elements: SnapshotElement[]): SnapshotElement | null {
  const editable = elements.filter(
    (e) => !e.disabled && (e.role === 'searchbox' || e.role === 'combobox' || e.role === 'textbox')
  );
  if (editable.length === 0) return null;

  const explicitSearchbox = editable.find((e) => e.role === 'searchbox');
  if (explicitSearchbox) return explicitSearchbox;

  const searchWord = /\b(search|query|find|ask|lookup)\b/i;
  const namedSearch = editable.find(
    (e) => searchWord.test(e.name) || (e.description && searchWord.test(e.description))
  );
  if (namedSearch) return namedSearch;

  const focusedCombobox = editable.find((e) => e.focused);
  if (focusedCombobox) return focusedCombobox;

  return editable[0] ?? null;
}
