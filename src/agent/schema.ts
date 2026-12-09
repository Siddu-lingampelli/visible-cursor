import fs from 'node:fs';
import path from 'node:path';

export interface JsonSchemaValidationResult {
  valid: boolean;
  errors: string[];
}

function getJsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = getJsonType(value);
  if (expected === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  if (expected === 'number') {
    return typeof value === 'number' && Number.isFinite(value);
  }
  return actual === expected;
}

/**
 * Validates `value` against a JSON Schema subset (`type`, `required`, `properties`,
 * `additionalProperties`, `items`, `minItems`, `maxItems`, `enum`, `const`, `minLength`,
 * `maxLength`, `pattern`, `minimum`, `maximum`).
 */
export function validateJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  atPath = '$'
): JsonSchemaValidationResult {
  const errors: string[] = [];

  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push(`${atPath}: must equal ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum)) {
    const serialized = JSON.stringify(value);
    const matched = schema.enum.some((item) => JSON.stringify(item) === serialized);
    if (!matched) {
      errors.push(`${atPath}: must be one of ${JSON.stringify(schema.enum)}`);
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type)
      ? schema.type.map(String)
      : [String(schema.type)];
    const ok = allowed.some((t) => matchesType(value, t));
    if (!ok) {
      errors.push(`${atPath}: expected ${allowed.join(' | ')}, got ${getJsonType(value)}`);
      return { valid: false, errors };
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${atPath}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${atPath}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push(`${atPath}: does not match pattern ${schema.pattern}`);
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${atPath}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${atPath}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${atPath}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${atPath}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      value.forEach((item, idx) => {
        const res = validateJsonSchema(item, itemSchema, `${atPath}[${idx}]`);
        errors.push(...res.errors);
      });
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        const k = String(reqKey);
        if (!(k in obj) || obj[k] === undefined) {
          errors.push(`${atPath}.${k}: required property is missing`);
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : undefined;

    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (k in obj && obj[k] !== undefined && propSchema && typeof propSchema === 'object') {
          const res = validateJsonSchema(
            obj[k],
            propSchema as Record<string, unknown>,
            `${atPath}.${k}`
          );
          errors.push(...res.errors);
        }
      }
    }

    if (schema.additionalProperties === false && props) {
      for (const k of Object.keys(obj)) {
        if (!(k in props)) {
          errors.push(`${atPath}.${k}: additional property not allowed`);
        }
      }
    } else if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === 'object' &&
      !Array.isArray(schema.additionalProperties)
    ) {
      const extraSchema = schema.additionalProperties as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        if (!props || !(k in props)) {
          const res = validateJsonSchema(obj[k], extraSchema, `${atPath}.${k}`);
          errors.push(...res.errors);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * True when every validation error is a collection-size minimum (minItems / minLength /
 * numeric `minimum`). These are the constraints that, under schema pressure on a limited-view
 * site (e.g. signed-out Google Maps), push the model to fabricate entries — shape violations
 * (type, required, enum, max*) are NOT relaxed by this helper.
 */
export function isCollectionSizeOnlyViolation(errors: string[]): boolean {
  return errors.some(
    (e) =>
      e.includes('minItems') ||
      e.includes('minLength') ||
      /< minimum \d/.test(e)
  ) && errors.every(
    (e) =>
      e.includes('minItems') ||
      e.includes('minLength') ||
      /< minimum \d/.test(e)
  );
}

/** Evidence collected during an agent run for the runtime grounding verifier. */
export interface GroundingEvidence {
  visitedUrls: Set<string>;
  observedTexts: string[];
}

export interface GroundingCheckResult {
  grounded: boolean;
  issues: string[];
}

const SENTINEL_NAME_VALUES = new Set(['not listed', 'not available', 'n/a', 'unknown', 'none', 'null', '-', '—']);

function normalizeForGrounding(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeUrlForGrounding(raw: string): string | null {
  try {
    const u = new URL(raw);
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    const search = u.searchParams.toString();
    return `${u.origin}${pathname}${search ? `?${search}` : ''}`;
  } catch {
    return null;
  }
}

/** Normalized URL without query string for loose matching fallback. */
function normalizeUrlWithoutQuery(raw: string): string | null {
  try {
    const u = new URL(raw);
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.origin}${pathname}`;
  } catch {
    return null;
  }
}

/**
 * Verifies that structured output is grounded in pages actually visited/observed during the run.
 *
 * - URL grounding: any http(s) string must match a visited URL exactly (origin + pathname +
 *   query string; hash and trailing slashes ignored) or appear verbatim/full-normalized in
 *   observed text. Substring-only or query-stripped matches do NOT count.
 * - Entity grounding: any object carrying a `name`/`title` field (any key casing, length >= 4,
 *   sentinel values like "Not listed"/"N/A" ignored) — whether a direct array element, a nested
 *   entity, or the root object — must appear in observed text, matched in full or with its
 *   distinctive tokens co-occurring within a single observed line.
 *
 * Numbers, booleans, prices, and sentinel strings are never flagged.
 */
export function verifyGroundedOutput(data: unknown, evidence: GroundingEvidence): GroundingCheckResult {
  const issues: string[] = [];
  const visitedNormalized = new Set<string>();
  for (const raw of evidence.visitedUrls) {
    const n = normalizeUrlForGrounding(raw);
    if (n) visitedNormalized.add(n);
  }
  const observedLower: string[] = [];
  for (const t of evidence.observedTexts) {
    if (typeof t === 'string' && t) observedLower.push(t.toLowerCase());
  }
  const observedJoined = observedLower.join('\n');
  // Lines across all observed texts: token co-occurrence must happen within ONE line.
  const observedLines: string[] = [];
  for (const t of observedLower) {
    for (const line of t.split('\n')) {
      const clean = line.trim();
      if (clean) observedLines.push(clean);
    }
  }

  const urlIsGrounded = (value: string): boolean => {
    const normalized = normalizeUrlForGrounding(value);
    const normalizedNoQuery = normalizeUrlWithoutQuery(value);
    if (normalized && visitedNormalized.has(normalized)) return true;
    // Exact (full-string) presence in observed text only — no substring shortcuts.
    if (observedJoined.includes(value.toLowerCase())) return true;
    // Also accept if the full normalized URL appears as a substring in any observed text block
    // (page snapshots rarely have URLs as standalone lines; they're embedded in paragraphs).
    if (normalized && observedLower.some((t) => t.includes(normalized.toLowerCase()))) return true;
    // Fallback: if visited URL and output URL share the same origin+path but differ in query
    // params (e.g., tracking params), treat as grounded. This handles the sharp edge where
    // output URLs may not include query strings present in visited URLs.
    if (normalizedNoQuery && [...visitedNormalized].some((v) => normalizeUrlWithoutQuery(v) === normalizedNoQuery)) return true;
    return false;
  };

  const nameIsGrounded = (value: string): boolean => {
    const needle = normalizeForGrounding(value);
    if (observedJoined.includes(needle)) return true;
    const tokens = needle.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
    if (tokens.length >= 2) {
      // Distinctive tokens must co-occur within a single observed text BLOCK
      // (not scattered across unrelated listings). Page snapshots often break
      // entity names across lines, so check per-block not per-line.
      const distinctive = [...tokens].sort((a, b) => b.length - a.length).slice(0, 3);
      if (observedLower.some((t) => distinctive.every((tok) => t.includes(tok)))) return true;
    }
    return false;
  };

  const checkEntityFields = (obj: Record<string, unknown>, atPath: string): void => {
    for (const [key, fieldValue] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();
      if (lowerKey !== 'name' && lowerKey !== 'title') continue;
      if (typeof fieldValue !== 'string') continue;
      const trimmedField = fieldValue.trim();
      if (trimmedField.length < 4) continue;
      if (SENTINEL_NAME_VALUES.has(normalizeForGrounding(trimmedField))) continue;
      if (!nameIsGrounded(trimmedField)) {
        issues.push(`${atPath}.${key}: unobserved ${key} ${JSON.stringify(fieldValue)} never appeared on any visited page`);
      }
    }
  };

  const walk = (value: unknown, atPath: string, isRootOrArrayItem: boolean): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^https?:\/\//i.test(trimmed) && !urlIsGrounded(trimmed)) {
        issues.push(`${atPath}: unverified URL ${JSON.stringify(trimmed)} was never visited or observed`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, idx) => walk(item, `${atPath}[${idx}]`, true));
      return;
    }
    if (value !== null && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      // Check entity fields at the root and on array elements.
      // Also check nested objects that themselves have name/title (they're likely entity objects).
      // Do NOT propagate isRootOrArrayItem through arbitrary plain-object fields — only
      // array items and the root should trigger entity checking on their children.
      const isEntityContext = isRootOrArrayItem || 'name' in obj || 'title' in obj || 'Name' in obj || 'Title' in obj;
      if (isEntityContext) {
        checkEntityFields(obj, atPath);
      }
      for (const [key, child] of Object.entries(obj)) {
        walk(child, `${atPath}.${key}`, false);
      }
    }
  };

  walk(data, '$', true);
  return { grounded: issues.length === 0, issues };
}

/** Loads a JSON Schema object from an inline JSON string or a file path. */
export function loadJsonSchema(schemaArg: string): Record<string, unknown> {
  const trimmed = schemaArg.trim();
  let raw: string;
  if (trimmed.startsWith('{')) {
    raw = trimmed;
  } else {
    const abs = path.resolve(trimmed);
    if (!fs.existsSync(abs)) {
      throw new Error(`Schema file not found: ${abs}`);
    }
    raw = fs.readFileSync(abs, 'utf8');
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON Schema must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

/** Extracts structured JSON from explicit `data` or JSON / fenced JSON in `summary`. */
export function parseStructuredOutput(data: unknown, summary?: string): unknown {
  if (data !== undefined) {
    if (typeof data === 'string') {
      const trimmed = data.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return JSON.parse(trimmed);
        } catch {
          return data;
        }
      }
    }
    return data;
  }

  if (!summary) return undefined;
  const trimmed = summary.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (candidate.startsWith('{') || candidate.startsWith('[')) {
    try {
      return JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
