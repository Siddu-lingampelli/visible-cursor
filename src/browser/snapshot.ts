import type { CdpClient } from '../cdp/client.js';
import { CURSOR_HOST_ID } from '../cursor/overlay.js';
import type {
  Rect,
  SemanticFindQuery,
  SnapshotDiffResult,
  SnapshotElement,
  SnapshotResult,
} from '../types.js';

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

/**
 * Collects visible interactive elements across the page, open Shadow DOM roots,
 * and accessible same-origin iframes in true visual reading order.
 */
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

        const queryDeep = (root, sel) => {
          const out = [];
          const visit = (node) => {
            if (!node || !node.querySelectorAll) return;
            for (const el of node.querySelectorAll(sel)) out.push(el);
            for (const host of node.querySelectorAll('*')) {
              if (host.shadowRoot) visit(host.shadowRoot);
            }
          };
          visit(root);
          return out;
        };

        const walkDoc = (doc, offX, offY, frameIndex) => {
          const view = doc.defaultView || window;
          const nodes = queryDeep(doc, selector);
          for (const el of nodes) {
            if (seenElements.has(el)) continue;
            seenElements.add(el);

            if (el.id === ${JSON.stringify(CURSOR_HOST_ID)} || el.closest?.('#' + ${JSON.stringify(CURSOR_HOST_ID)})) {
              continue;
            }
            if (el.closest?.('#__cbh_annotations__, #__cbh_highlight__, [aria-hidden="true"]')) {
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
            const isFooter = Boolean(el.closest?.('footer, [role="contentinfo"], #navFooter'));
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
          for (const fr of queryDeep(doc, 'iframe')) {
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
 * (piercing open Shadow DOM, same-origin iframes, and out-of-process iframes).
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

  let nextCounter = elements.length + 1;
  let oopifIdx = Math.max(0, ...elements.map((e) => e.frameIndex ?? 0)) + 1;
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

/**
 * Resolves a semantic locator (`role`, `text`, `label`, `placeholder`, `testid`, `css`)
 * optionally scoped inside a parent selector (`within`) and selecting the `nth` (0-based) match.
 * Pierces open Shadow DOM and accessible same-origin iframes.
 */
export async function findSemanticElementObject(
  cdp: CdpClient,
  sessionId: string,
  query: SemanticFindQuery
): Promise<{ objectId: string; totalMatches: number; matchedIndex: number; label: string } | null> {
  const evalRes = await cdp.send<{
    result?: { value?: { total: number; index: number; label: string } };
  }>(
    'Runtime.evaluate',
    {
      expression: `(() => {
        const q = ${JSON.stringify(query)};
        const storeSym = Symbol.for('cbh.findMatch');

        const queryDeep = (root, sel) => {
          const out = [];
          const visit = (node) => {
            if (!node || !node.querySelectorAll) return;
            try {
              for (const el of node.querySelectorAll(sel)) out.push(el);
            } catch {}
            for (const host of node.querySelectorAll('*')) {
              if (host.shadowRoot) visit(host.shadowRoot);
            }
          };
          visit(root);
          return out;
        };

        const collectDocs = (doc) => {
          const docs = [doc];
          for (const fr of queryDeep(doc, 'iframe')) {
            try {
              if (fr.contentDocument) docs.push(...collectDocs(fr.contentDocument));
            } catch {}
          }
          return docs;
        };

        const docs = collectDocs(document);
        let roots = docs;
        if (q.within) {
          roots = [];
          for (const doc of docs) {
            roots.push(...queryDeep(doc, q.within));
          }
          if (roots.length === 0) return { total: 0, index: -1, label: '' };
        }

        const isVisible = (el) => {
          const doc = el.ownerDocument || document;
          const view = doc.defaultView || window;
          const style = view.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const inferRole = (el) => {
          const explicit = (el.getAttribute('role') || '').toLowerCase();
          if (explicit) return explicit;
          const tag = el.tagName.toLowerCase();
          if (tag === 'a') return 'link';
          if (tag === 'button') return 'button';
          if (tag === 'select') return 'combobox';
          if (tag === 'textarea') return 'textbox';
          if (tag === 'input') {
            const t = (el.type || 'text').toLowerCase();
            if (t === 'search') return 'searchbox';
            if (t === 'checkbox') return 'checkbox';
            if (t === 'radio') return 'radio';
            if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
            return 'textbox';
          }
          return '';
        };

        const needle = String(q.value || '').trim().toLowerCase();
        const matches = [];
        const seen = new Set();

        for (const root of roots) {
          if (q.by === 'css') {
            for (const el of queryDeep(root, q.value)) {
              if (!seen.has(el) && isVisible(el)) {
                seen.add(el);
                matches.push(el);
              }
            }
            continue;
          }

          if (q.by === 'testid') {
            for (const el of queryDeep(root, '[data-testid], [data-test-id], [data-test]')) {
              if (seen.has(el) || !isVisible(el)) continue;
              const tid = (el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-test') || '').toLowerCase();
              if (tid === needle || tid.includes(needle)) {
                seen.add(el);
                matches.push(el);
              }
            }
            continue;
          }

          const candidates = queryDeep(
            root,
            'a, button, input, textarea, select, label, [role], [tabindex], [contenteditable="true"]'
          );
          for (const el of candidates) {
            if (seen.has(el) || !isVisible(el)) continue;
            if (q.by === 'role') {
              const parts = needle.split(':');
              const wantedRole = parts[0].trim();
              const wantedName = parts.slice(1).join(':').trim();
              if (inferRole(el) !== wantedRole) continue;
              if (wantedName) {
                const txt = (el.getAttribute('aria-label') || el.innerText || el.textContent || el.value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                if (!txt.includes(wantedName)) continue;
              }
              seen.add(el);
              matches.push(el);
            } else if (q.by === 'placeholder') {
              const ph = (el.getAttribute('placeholder') || '').toLowerCase();
              if (ph === needle || ph.includes(needle)) {
                seen.add(el);
                matches.push(el);
              }
            } else if (q.by === 'label') {
              const aria = (el.getAttribute('aria-label') || '').toLowerCase();
              if (aria === needle || aria.includes(needle)) {
                seen.add(el);
                matches.push(el);
              } else if (el.tagName.toLowerCase() === 'label') {
                const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                if (txt === needle || txt.includes(needle)) {
                  const target = el.control || (el.htmlFor ? (el.ownerDocument || document).getElementById(el.htmlFor) : null) || el;
                  if (target && !seen.has(target) && isVisible(target)) {
                    seen.add(target);
                    matches.push(target);
                  }
                }
              }
            } else if (q.by === 'text') {
              const txt = (el.getAttribute('aria-label') || el.innerText || el.textContent || el.value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
              if (txt === needle || txt.includes(needle)) {
                seen.add(el);
                matches.push(el);
              }
            }
          }
        }

        if (matches.length === 0) {
          globalThis[storeSym] = null;
          return { total: 0, index: -1, label: '' };
        }

        const idx = typeof q.nth === 'number'
          ? (q.nth < 0 ? Math.max(0, matches.length + q.nth) : Math.min(matches.length - 1, q.nth))
          : 0;
        const chosen = matches[idx];
        globalThis[storeSym] = chosen;
        const label = (
          chosen.getAttribute('aria-label') ||
          chosen.getAttribute('placeholder') ||
          chosen.innerText ||
          chosen.textContent ||
          chosen.tagName
        ).replace(/\\s+/g, ' ').trim().slice(0, 60);
        return { total: matches.length, index: idx, label };
      })()`,
      returnByValue: true,
    },
    sessionId
  );

  const info = evalRes.result?.value;
  if (!info || info.total === 0) return null;

  const objRes = await cdp.send<{ result?: { objectId?: string } }>(
    'Runtime.evaluate',
    { expression: `globalThis[Symbol.for('cbh.findMatch')] || null` },
    sessionId
  );
  if (!objRes.result?.objectId) return null;

  return {
    objectId: objRes.result.objectId,
    totalMatches: info.total,
    matchedIndex: info.index,
    label: info.label,
  };
}

/** Extracts clean reader-mode text from `<article>`, visible `[role="main"]` panels, or `document.body`. */
export async function extractReadableText(
  cdp: CdpClient,
  sessionId: string
): Promise<{ url: string; title: string; text: string; wordCount: number }> {
  const res = await cdp.send<{
    result?: { value?: { url: string; title: string; text: string; wordCount: number } };
  }>(
    'Runtime.evaluate',
    {
      expression: `(() => {
        const isVisible = (el) => {
          const s = getComputedStyle(el);
          if (s.display === 'none' || s.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 20;
        };

        // Catalog/list pages (e.g. books.toscrape.com) render one <article> per card, so
        // querySelector('article') would keep only the first card. Keep every visible article.
        const visibleArticles = Array.from(document.querySelectorAll('article')).filter(isVisible);
        let roots = [];
        if (visibleArticles.length > 0) {
          roots = visibleArticles;
        } else {
          const mains = Array.from(document.querySelectorAll('main, [role="main"]')).filter(isVisible);
          // On split-pane apps (like Google Maps), put the newly opened detail pane (further right) first
          if (mains.length > 1) {
            mains.sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left);
          }
          roots = mains.length > 0 ? mains : (document.body ? [document.body] : []);
        }

        if (roots.length === 0) {
          return { url: location.href, title: document.title, text: '', wordCount: 0 };
        }

        const blocks = [];
        const seenLines = new Set();
        for (const root of roots) {
          // Use live innerText (never detached cloneNode) so layout line-breaks & hidden-element filtering work properly
          const raw = (root.innerText || '').split(/\\r?\\n/);
          for (const line of raw) {
            const clean = line.replace(/\\s+/g, ' ').trim();
            if (!clean) continue;
            if (clean.length <= 2 && /^[^0-9A-Za-z]$/.test(clean)) continue;
            if (!seenLines.has(clean)) {
              seenLines.add(clean);
              blocks.push(clean);
            }
          }
        }

        const text = blocks.join('\\n').slice(0, 14000);
        const words = text ? text.split(/\\s+/).length : 0;
        return { url: location.href, title: document.title, text, wordCount: words };
      })()`,
      returnByValue: true,
    },
    sessionId
  );

  return (
    res.result?.value ?? {
      url: '',
      title: '',
      text: '',
      wordCount: 0,
    }
  );
}

/** Computes a clean line-level semantic diff between two snapshot text blocks. */
export function computeSnapshotDiff(previousText: string, currentText: string): SnapshotDiffResult {
  const prevLines = previousText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const currLines = currentText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  const prevSet = new Set(prevLines);
  const currSet = new Set(currLines);

  const removed = prevLines.filter((l) => !currSet.has(l));
  const added = currLines.filter((l) => !prevSet.has(l));
  const changed = added.length > 0 || removed.length > 0;

  const diffLines: string[] = [
    ...removed.map((l) => `- ${l}`),
    ...added.map((l) => `+ ${l}`),
  ];

  return {
    added,
    removed,
    changed,
    summary: changed
      ? `+${added.length} added, -${removed.length} removed`
      : 'No changes detected between snapshots',
    diffText: diffLines.length > 0 ? diffLines.join('\n') : '(identical)',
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
