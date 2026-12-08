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

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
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
 * Extracts a compact, AI-friendly accessibility snapshot of the active page,
 * assigning stable short refs (`@e1`, `@e2`, ...) mapped to `backendDOMNodeId`.
 */
export async function captureAccessibilitySnapshot(
  cdp: CdpClient,
  sessionId: string,
  options: { includeContext?: boolean; maxItems?: number } = {}
): Promise<SnapshotResult> {
  const maxItems = options.maxItems ?? 120;

  const [metaRes, axRes] = await Promise.all([
    cdp.send<{ result?: { value?: { url?: string; title?: string } } }>(
      'Runtime.evaluate',
      {
        expression: `({ url: location.href, title: document.title })`,
        returnByValue: true,
      },
      sessionId
    ),
    cdp.send<{ nodes?: AxNode[] }>('Accessibility.getFullAXTree', {}, sessionId),
  ]);

  const url = metaRes.result?.value?.url ?? '';
  const title = metaRes.result?.value?.title ?? '';
  const nodes = axRes.nodes ?? [];

  const elements: SnapshotElement[] = [];
  const lines: string[] = [`URL: ${url}`, `Title: ${title}`];
  let refCounter = 1;

  for (const node of nodes) {
    if (elements.length >= maxItems) break;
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
    if (!node.backendDOMNodeId) continue;
    if (getProp(node, 'hidden') === true) continue;

    // Skip nameless generic links/buttons unless they carry value/description
    if (!name && !value && !description && role !== 'textbox' && role !== 'searchbox' && role !== 'combobox') {
      continue;
    }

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
      ...(focused ? { focused } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(disabled ? { disabled } : {}),
    };
    elements.push(item);

    const flags: string[] = [];
    if (value) flags.push(`value=${JSON.stringify(value)}`);
    if (focused) flags.push('focused');
    if (disabled) flags.push('disabled');
    if (checked !== undefined) flags.push(`checked=${String(checked)}`);
    const labelPart = name ? ` ${JSON.stringify(name)}` : '';
    const extraPart = flags.length > 0 ? ` (${flags.join(', ')})` : '';
    lines.push(`${ref} [${role}]${labelPart}${extraPart}`);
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

  // 1. Exact accessible name match
  const exact = candidates.find((e) => e.name.toLowerCase() === lower);
  if (exact) return exact;

  // 2. Prefix match
  const prefix = candidates.find((e) => e.name.toLowerCase().startsWith(lower));
  if (prefix) return prefix;

  // 3. Substring match on name, description, or value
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
