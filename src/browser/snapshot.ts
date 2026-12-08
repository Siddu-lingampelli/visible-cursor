import type { CdpClient } from '../cdp/client.js';
import { CURSOR_HOST_ID } from '../cursor/overlay.js';
import type { SnapshotElement, SnapshotResult } from '../types.js';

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
  childIds?: string[];
  backendDOMNodeId?: number;
}

export interface FrameSessionRef {
  targetId: string;
  sessionId: string;
  url: string;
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

async function collectFromSession(
  cdp: CdpClient,
  sessionId: string,
  options: { includeContext?: boolean; maxItems: number; frameIndex?: number; frameId?: string },
  startCounter: number,
  seenAcrossFrames?: Set<number>
): Promise<{ items: SnapshotElement[]; lines: string[]; nextCounter: number }> {
  const axRes = await cdp.send<{ nodes?: AxNode[] }>(
    'Accessibility.getFullAXTree',
    options.frameId ? { frameId: options.frameId } : {},
    sessionId
  );
  const nodes = axRes.nodes ?? [];
  const items: SnapshotElement[] = [];
  const lines: string[] = [];
  const seenBackendIds = seenAcrossFrames ?? new Set<number>();
  let refCounter = startCounter;

  for (const node of nodes) {
    if (items.length >= options.maxItems) break;
    if (node.ignored) continue;

    const role = asString(node.role).toLowerCase();
    const name = asString(node.name);
    const description = asString(node.description);
    const value = asString(node.value);

    if (name === CURSOR_HOST_ID || description === CURSOR_HOST_ID) {
      continue;
    }

    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isContext = options.includeContext && CONTEXT_ROLES.has(role);
    if (!isInteractive && !isContext) continue;
    if (!node.backendDOMNodeId || seenBackendIds.has(node.backendDOMNodeId)) continue;
    if (getProp(node, 'hidden') === true) continue;

    if (
      !name &&
      !value &&
      !description &&
      role !== 'textbox' &&
      role !== 'searchbox' &&
      role !== 'combobox' &&
      role !== 'listbox'
    ) {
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

    const item: SnapshotElement = {
      ref,
      role,
      name,
      ...(value ? { value } : {}),
      ...(description ? { description } : {}),
      backendDOMNodeId: node.backendDOMNodeId,
      frameSessionId: sessionId,
      ...(options.frameIndex !== undefined ? { frameIndex: options.frameIndex } : {}),
      ...(focused ? { focused } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(disabled ? { disabled } : {}),
    };
    items.push(item);

    const flags: string[] = [];
    if (options.frameIndex !== undefined) flags.push(`iframe:${options.frameIndex}`);
    if (value) flags.push(`value=${JSON.stringify(value)}`);
    if (focused) flags.push('focused');
    if (disabled) flags.push('disabled');
    if (checked !== undefined) flags.push(`checked=${String(checked)}`);
    const labelPart = name ? ` ${JSON.stringify(name)}` : '';
    const extraPart = flags.length > 0 ? ` (${flags.join(', ')})` : '';
    lines.push(`${ref} [${role}]${labelPart}${extraPart}`);
  }

  return { items, lines, nextCounter: refCounter };
}

/**
 * Extracts a compact, AI-friendly accessibility snapshot of the active page
 * and any attached out-of-process iframe sessions, assigning `@e1`, `@e2`, ... refs.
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
  const maxItems = options.maxItems ?? 150;

  const metaRes = await cdp.send<{ result?: { value?: { url?: string; title?: string } } }>(
    'Runtime.evaluate',
    {
      expression: `({ url: location.href, title: document.title })`,
      returnByValue: true,
    },
    sessionId
  );

  const url = metaRes.result?.value?.url ?? '';
  const title = metaRes.result?.value?.title ?? '';

  const seenMainBackendIds = new Set<number>();
  const mainCollected = await collectFromSession(
    cdp,
    sessionId,
    { includeContext: options.includeContext, maxItems },
    1,
    seenMainBackendIds
  );

  const elements = [...mainCollected.items];
  const lines = [`URL: ${url}`, `Title: ${title}`, ...mainCollected.lines];
  let nextCounter = mainCollected.nextCounter;
  let iframeCounter = 1;

  // Inspect any same-process child frames returned by Page.getFrameTree
  try {
    interface FrameTreeNode {
      frame?: { id?: string };
      childFrames?: FrameTreeNode[];
    }
    const treeRes = await cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', {}, sessionId);
    const childIds: string[] = [];
    const walk = (node?: FrameTreeNode) => {
      for (const child of node?.childFrames ?? []) {
        if (child.frame?.id) childIds.push(child.frame.id);
        walk(child);
      }
    };
    walk(treeRes.frameTree);

    for (const fid of childIds) {
      if (elements.length >= maxItems) break;
      try {
        const res = await collectFromSession(
          cdp,
          sessionId,
          {
            includeContext: options.includeContext,
            maxItems: maxItems - elements.length,
            frameIndex: iframeCounter,
            frameId: fid,
          },
          nextCounter,
          seenMainBackendIds
        );
        if (res.items.length > 0) {
          iframeCounter++;
          elements.push(...res.items);
          lines.push(...res.lines);
          nextCounter = res.nextCounter;
        }
      } catch {
        // Out-of-process frames are handled below via attached iframe sessions
      }
    }
  } catch {
    // ignore if frame tree unavailable
  }

  const iframes = options.iframeSessions ?? [];
  for (let i = 0; i < iframes.length && elements.length < maxItems; i++) {
    const frame = iframes[i];
    try {
      const remaining = maxItems - elements.length;
      const frameCollected = await collectFromSession(
        cdp,
        frame.sessionId,
        { includeContext: options.includeContext, maxItems: remaining, frameIndex: iframeCounter },
        nextCounter
      );
      if (frameCollected.items.length > 0) {
        iframeCounter++;
        elements.push(...frameCollected.items);
        lines.push(...frameCollected.lines);
        nextCounter = frameCollected.nextCounter;
      }
    } catch {
      // Ignore transient detached iframe targets
    }
  }

  return {
    url,
    title,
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
