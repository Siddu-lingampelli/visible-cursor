import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, sanitizeSessionName } from '../daemon/paths.js';
import type { EncryptedVaultEnvelope, SecurityPolicy } from '../types.js';

const DEFAULT_DESTRUCTIVE_KEYWORDS = [
  'delete',
  'remove account',
  'close account',
  'erase',
  'destroy',
  'pay now',
  'place order',
  'complete purchase',
  'confirm payment',
  'buy now',
  'checkout',
  'transfer',
  'send money',
];

function matchDomainPattern(hostname: string, pattern: string): boolean {
  const cleanHost = hostname.toLowerCase();
  const cleanPat = pattern.trim().toLowerCase();
  if (!cleanPat) return false;
  if (cleanPat === '*') return true;
  if (cleanPat.startsWith('*.')) {
    const suffix = cleanPat.slice(2);
    return cleanHost === suffix || cleanHost.endsWith(`.${suffix}`);
  }
  return cleanHost === cleanPat;
}

const DEFAULT_ALLOWED_SCHEMES = ['http:', 'https:'];

/** True when `scheme` (e.g. "https:") is permitted for navigation under `policy`. */
export function isUrlSchemeAllowed(scheme: string, policy: SecurityPolicy): boolean {
  const allowed = policy.allowedSchemes && policy.allowedSchemes.length > 0
    ? policy.allowedSchemes
    : DEFAULT_ALLOWED_SCHEMES;
  return allowed.map((s) => s.toLowerCase().replace(/:$/, '') + ':').includes(scheme.toLowerCase());
}

/** Checks whether navigating to `url` is permitted by the configured scheme/domain policy. */
export function checkUrlSecurity(
  url: string,
  policy: SecurityPolicy
): { allowed: boolean; reason?: string } {
  const trimmed = url.trim();
  if (!trimmed || trimmed === 'about:blank') {
    return { allowed: true };
  }

  let parsed: URL;
  try {
    parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return { allowed: false, reason: `Invalid URL: ${url}` };
  }

  // Scheme allowlist: blocks javascript:/file:/chrome:/data:/etc. by default.
  // NOTE (breaking change): data: URLs were previously allowed unconditionally; they are
  // now opt-in via --allowed-schemes (e.g. `--allowed-schemes http,https,data`).
  if (!isUrlSchemeAllowed(parsed.protocol, policy)) {
    return {
      allowed: false,
      reason: `URL scheme "${parsed.protocol}" is blocked by security policy (allowed: ${(policy.allowedSchemes ?? DEFAULT_ALLOWED_SCHEMES).join(', ')}). To permit it, pass --allowed-schemes including "${parsed.protocol.replace(':', '')}".`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (policy.blockedDomains && policy.blockedDomains.length > 0) {
    if (policy.blockedDomains.some((pat) => matchDomainPattern(host, pat))) {
      return { allowed: false, reason: `Domain "${host}" is blocked by security policy.` };
    }
  }

  if (policy.allowedDomains && policy.allowedDomains.length > 0) {
    if (!policy.allowedDomains.some((pat) => matchDomainPattern(host, pat))) {
      return {
        allowed: false,
        reason: `Domain "${host}" is not in allowedDomains [${policy.allowedDomains.join(', ')}].`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Resolves `candidate` to its realpath and verifies it is the allowed upload directory
 * itself or inside it. Returns the realpath on success; throws otherwise. When no
 * allowedDir is configured the (realpath-resolved) candidate is returned unchanged —
 * uploads stay zero-friction unless an operator opts into a sandbox directory.
 */
export function assertUploadPathAllowed(candidate: string, allowedDir?: string): string {
  const abs = path.resolve(candidate);
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new Error(`Upload file not found: ${abs}`);
  }

  if (!allowedDir) return real;

  const allowedAbs = path.resolve(allowedDir);
  let allowedReal: string;
  try {
    allowedReal = fs.realpathSync(allowedAbs);
  } catch {
    allowedReal = allowedAbs;
  }

  if (real !== allowedReal && !real.startsWith(allowedReal + path.sep)) {
    throw new Error(
      `Upload path "${real}" is outside the allowed upload directory "${allowedReal}". ` +
        `Set --allowed-dir / CBH_ALLOWED_DIR to a directory containing the file, or remove the restriction.`
    );
  }
  return real;
}

/** Checks whether clicking/submitting `targetLabel` matches a gated destructive action policy. */
export function matchDestructiveAction(
  targetLabel: string,
  policy: SecurityPolicy
): string | null {
  if (!policy.guardDestructive && (!policy.confirmActions || policy.confirmActions.length === 0)) {
    return null;
  }

  const lower = targetLabel.toLowerCase();
  const patterns =
    policy.confirmActions && policy.confirmActions.length > 0
      ? policy.confirmActions
      : DEFAULT_DESTRUCTIVE_KEYWORDS;

  for (const pat of patterns) {
    const needle = pat.trim().toLowerCase();
    if (needle && lower.includes(needle)) {
      return `Target "${targetLabel}" matched confirmation policy rule "${pat}".`;
    }
  }
  return null;
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32);
}

/** Encrypts any JSON-serializable object into an authenticated AES-256-GCM envelope. */
export function encryptVaultData(data: unknown, passphrase: string): EncryptedVaultEnvelope {
  if (!passphrase) {
    throw new Error('Passphrase is required for vault encryption.');
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    encrypted: true,
    algorithm: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/** Decrypts an AES-256-GCM envelope back to its original JSON value. */
export function decryptVaultData<T>(envelope: EncryptedVaultEnvelope, passphrase: string): T {
  if (!passphrase) {
    throw new Error('Passphrase (or CURSOR_BROWSER_VAULT_KEY) is required to decrypt vault data.');
  }
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const key = deriveKey(passphrase, salt);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain) as T;
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedVaultEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as EncryptedVaultEnvelope).encrypted === true &&
    (value as EncryptedVaultEnvelope).algorithm === 'aes-256-gcm'
  );
}

function getVaultDir(): string {
  const dir = path.join(getHomeDir(), 'vault');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export interface StoredVaultEntry {
  name: string;
  url: string;
  username: string;
  password: string;
  createdAt: string;
}

export function saveVaultEntry(entry: StoredVaultEntry, passphrase: string): string {
  const name = sanitizeSessionName(entry.name);
  const file = path.join(getVaultDir(), `${name}.vault.json`);
  const env = encryptVaultData(entry, passphrase);
  fs.writeFileSync(file, JSON.stringify(env, null, 2), 'utf8');
  return file;
}

export function loadVaultEntry(name: string, passphrase: string): StoredVaultEntry {
  const safe = sanitizeSessionName(name);
  const file = path.join(getVaultDir(), `${safe}.vault.json`);
  if (!fs.existsSync(file)) {
    throw new Error(`Auth vault profile "${safe}" not found.`);
  }
  const env = JSON.parse(fs.readFileSync(file, 'utf8')) as EncryptedVaultEnvelope;
  return decryptVaultData<StoredVaultEntry>(env, passphrase);
}

export function listVaultEntries(): string[] {
  const dir = getVaultDir();
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.vault.json'))
    .map((f) => f.replace(/\.vault\.json$/, ''));
}

export function deleteVaultEntry(name: string): boolean {
  const safe = sanitizeSessionName(name);
  const file = path.join(getVaultDir(), `${safe}.vault.json`);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}
