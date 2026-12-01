/**
 * Shield threat-memory store.
 *
 * Durable payload: AES-GCM envelope on Walrus (blobs are public; never write
 * plaintext). Small per-owner index: AGENT_STORE KV, with an in-memory
 * fallback so unit tests and deploys without the binding stay green. The
 * index is Durable Object-ready (same get/put shape as StrawmanAgentDO).
 *
 * Full MemWal (@mysten-incubation/memwal) is a later backend: it needs a
 * MemWal account ID + delegate key from https://dev.memwal.ai and a relayer
 * that spends WAL/SUI. This store does not instantiate that SDK.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { base64ToBytes, bytesToBase64 } from '../../src/shared/encoding';
import type { WalrusClient, WalrusPutOptions } from './walrus-client';

export const MEMORY_KINDS = [
  'flagged_address',
  'poisoning_attempt',
  'homoglyph_ens',
  'allowlist',
  'note',
] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const DEFAULT_MEMORY_NAMESPACE = 'shield';
export const MEMORY_TEXT_MAX = 8 * 1024;
export const MEMORY_TAG_MAX = 16;
export const MEMORY_RECALL_LIMIT_MAX = 50;
export const MEMORY_ENVELOPE_MAGIC = 'SHM1';
export const MEMORY_KV_PREFIX = 'shield-memory:';

export interface ShieldMemory {
  id: string;
  owner: string;
  namespace: string;
  kind: MemoryKind;
  text: string;
  tags: string[];
  subject?: string;
  createdAt: number;
  forgottenAt?: number;
  blobId?: string;
  contentHash: string;
}

export interface RememberInput {
  owner: string;
  namespace?: string;
  kind?: string;
  text: string;
  tags?: string[];
  subject?: string;
  now?: number;
}

export interface RecallQuery {
  owner: string;
  namespace?: string;
  query?: string;
  kind?: string;
  subject?: string;
  tags?: string[];
  limit?: number;
  includeForgotten?: boolean;
}

export interface RecallHit extends ShieldMemory {
  score: number;
}

export interface ForgetInput {
  owner: string;
  namespace?: string;
  id?: string;
  subject?: string;
  query?: string;
  kind?: string;
  now?: number;
}

export interface MemoryStore {
  remember(input: RememberInput): Promise<ShieldMemory>;
  recall(query: RecallQuery): Promise<RecallHit[]>;
  forget(input: ForgetInput): Promise<{ forgotten: number; ids: string[] }>;
  list(owner: string, namespace?: string): Promise<ShieldMemory[]>;
}

export interface MemoryKvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface MemoryStoreEnv {
  AGENT_STORE?: { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> };
  AGENT_STORE_KEY?: string;
  MEMORY_ENCRYPTION_KEY?: string;
}

export class MemoryStoreError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'MemoryStoreError';
    this.status = status;
  }
}

const memoryIndexes = new Map<string, string>();

export function resetMemoryStore(): void {
  memoryIndexes.clear();
}

export function memoryIndexKey(owner: string, namespace: string): string {
  return `${MEMORY_KV_PREFIX}${owner.toLowerCase()}:${namespace}`;
}

export function parseMemoryKind(value?: string | null): MemoryKind {
  const kind = (value || 'note').trim().toLowerCase();
  if ((MEMORY_KINDS as readonly string[]).includes(kind)) return kind as MemoryKind;
  throw new MemoryStoreError(`Unknown memory kind: ${value}. Expected one of ${MEMORY_KINDS.join(', ')}.`);
}

export function normalizeNamespace(value?: string | null): string {
  const ns = (value || DEFAULT_MEMORY_NAMESPACE).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(ns)) {
    throw new MemoryStoreError('Namespace must be 1-64 characters of lowercase letters, digits, _ or -.');
  }
  return ns;
}

export function normalizeOwner(value?: string | null): string {
  const owner = (value || '').trim();
  if (!owner || owner.length > 128) throw new MemoryStoreError('Missing or invalid memory owner.');
  return owner;
}

export function hashMemoryContent(text: string): string {
  return Array.from(sha256(new TextEncoder().encode(text)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Strip credentials before a memory is stored. Addresses (0x + 40/64 hex)
 * are left intact — they are the threat-memory subject, not secrets.
 */
export function redactSecrets(text: string): { text: string; redacted: string[] } {
  const found = new Set<string>();
  let out = text;
  const patterns: Array<[RegExp, string]> = [
    [/\bsuiprivkey1[0-9a-z]+/gi, 'suiprivkey'],
    [/\b(sk-ant-|sk-or-|sk-)[A-Za-z0-9_-]{16,}/g, 'api_key'],
    [/\bBearer\s+[A-Za-z0-9._\-+=/]{12,}/gi, 'bearer_token'],
    [/\b(api[_-]?key|secret[_-]?key|private[_-]?key)\s*[:=]\s*\S+/gi, 'labeled_secret'],
  ];
  for (const [re, label] of patterns) {
    const next = out.replace(re, '[REDACTED]');
    if (next !== out) found.add(label);
    out = next;
  }
  return { text: out, redacted: [...found] };
}

export function memoryEncryptionKey(env?: MemoryStoreEnv | null): string | undefined {
  const explicit = env?.MEMORY_ENCRYPTION_KEY?.trim();
  if (explicit) return explicit;
  const fallback = env?.AGENT_STORE_KEY?.trim();
  return fallback || undefined;
}

async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptMemoryEnvelope(plaintext: Uint8Array, secret: string): Promise<Uint8Array> {
  const key = await aesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength) as ArrayBuffer,
  ));
  const out = new Uint8Array(4 + iv.length + cipher.length);
  out.set(new TextEncoder().encode(MEMORY_ENVELOPE_MAGIC), 0);
  out.set(iv, 4);
  out.set(cipher, 16);
  return out;
}

export async function decryptMemoryEnvelope(payload: Uint8Array, secret: string): Promise<Uint8Array> {
  const magic = new TextDecoder().decode(payload.slice(0, 4));
  if (magic !== MEMORY_ENVELOPE_MAGIC) throw new MemoryStoreError('Not a Shield Memory envelope.', 400);
  if (payload.length < 17) throw new MemoryStoreError('Memory envelope is malformed.', 400);
  const iv = payload.slice(4, 16);
  const cipher = payload.slice(16);
  const key = await aesKey(secret);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    cipher.buffer.slice(cipher.byteOffset, cipher.byteOffset + cipher.byteLength) as ArrayBuffer,
  ));
}

export function isMemoryEnvelope(payload: Uint8Array): boolean {
  return new TextDecoder().decode(payload.slice(0, 4)) === MEMORY_ENVELOPE_MAGIC;
}

export function encodeMemoryEnvelope(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

export function decodeMemoryEnvelope(value: string): Uint8Array {
  return base64ToBytes(value);
}

function memoryKv(env?: MemoryStoreEnv | null): MemoryKvLike {
  if (env?.AGENT_STORE) return env.AGENT_STORE;
  return {
    async get(key) {
      return memoryIndexes.get(key) ?? null;
    },
    async put(key, value) {
      memoryIndexes.set(key, value);
    },
  };
}

async function loadIndex(store: MemoryKvLike, owner: string, namespace: string): Promise<ShieldMemory[]> {
  const raw = await store.get(memoryIndexKey(owner, namespace));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as ShieldMemory[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveIndex(store: MemoryKvLike, owner: string, namespace: string, rows: ShieldMemory[]): Promise<void> {
  await store.put(memoryIndexKey(owner, namespace), JSON.stringify(rows));
}

function normalizeTags(tags?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags ?? []) {
    const value = String(tag).trim().toLowerCase();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value.slice(0, 64));
    if (out.length >= MEMORY_TAG_MAX) break;
  }
  return out;
}

function newMemoryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9:._-]+/).filter((t) => t.length >= 2);
}

export function scoreMemory(row: ShieldMemory, query: RecallQuery): number {
  if (query.kind && row.kind !== parseMemoryKind(query.kind)) return 0;
  if (query.subject && (row.subject || '').toLowerCase() !== query.subject.trim().toLowerCase()) return 0;
  if (query.tags && query.tags.length > 0) {
    const have = new Set(row.tags);
    if (!query.tags.every((t) => have.has(t.trim().toLowerCase()))) return 0;
  }
  const q = (query.query || '').trim().toLowerCase();
  if (!q) return 1;
  let score = 0;
  if (row.subject?.toLowerCase() === q) score += 8;
  else if (row.subject?.toLowerCase().includes(q)) score += 4;
  if (row.text.toLowerCase().includes(q)) score += 3;
  if (row.tags.some((t) => t === q || t.includes(q))) score += 2;
  if (row.kind.replace(/_/g, ' ').includes(q) || row.kind === q) score += 1;
  const tokens = tokenize(q);
  const hay = new Set(tokenize(`${row.text} ${row.subject ?? ''} ${row.tags.join(' ')} ${row.kind}`));
  for (const token of tokens) {
    if (hay.has(token)) score += 1;
  }
  return score;
}

function prepareRecord(input: RememberInput): { record: ShieldMemory; redacted: string[] } {
  const owner = normalizeOwner(input.owner);
  const namespace = normalizeNamespace(input.namespace);
  const kind = parseMemoryKind(input.kind);
  const raw = (input.text || '').trim();
  if (!raw) throw new MemoryStoreError('Missing memory text.');
  if (raw.length > MEMORY_TEXT_MAX) throw new MemoryStoreError(`Memory text exceeds ${MEMORY_TEXT_MAX} bytes.`);
  const { text, redacted } = redactSecrets(raw);
  const subject = input.subject?.trim() || undefined;
  const record: ShieldMemory = {
    id: newMemoryId(),
    owner,
    namespace,
    kind,
    text,
    tags: normalizeTags(input.tags),
    subject,
    createdAt: input.now ?? Date.now(),
    contentHash: hashMemoryContent(text),
  };
  return { record, redacted };
}

/** In-memory store used by unit tests. No network, no encryption key required. */
export function createInMemoryMemoryStore(): MemoryStore & { rows: ShieldMemory[] } {
  const rows: ShieldMemory[] = [];
  return {
    rows,
    async remember(input) {
      const { record } = prepareRecord(input);
      rows.push(record);
      return record;
    },
    async recall(query) {
      return recallFrom(rows, query);
    },
    async forget(input) {
      return forgetIn(rows, input);
    },
    async list(owner, namespace) {
      const ns = normalizeNamespace(namespace);
      const who = normalizeOwner(owner);
      return rows.filter((row) => row.owner.toLowerCase() === who.toLowerCase() && row.namespace === ns && !row.forgottenAt);
    },
  };
}

export function createWalrusMemoryStore(opts: {
  env?: MemoryStoreEnv | null;
  walrus: WalrusClient;
  putOptions?: WalrusPutOptions;
}): MemoryStore {
  const store = memoryKv(opts.env);
  const secret = memoryEncryptionKey(opts.env);
  return {
    async remember(input) {
      if (!secret) {
        throw new MemoryStoreError(
          'Refusing to write a Walrus memory blob without MEMORY_ENCRYPTION_KEY or AGENT_STORE_KEY. Walrus blobs are public.',
          503,
        );
      }
      const { record } = prepareRecord(input);
      const plaintext = new TextEncoder().encode(JSON.stringify(record));
      const envelope = await encryptMemoryEnvelope(plaintext, secret);
      const put = await opts.walrus.putBlob(envelope, opts.putOptions);
      record.blobId = put.blobId;
      const rows = await loadIndex(store, record.owner, record.namespace);
      rows.push(record);
      await saveIndex(store, record.owner, record.namespace, rows);
      return record;
    },
    async recall(query) {
      const owner = normalizeOwner(query.owner);
      const namespace = normalizeNamespace(query.namespace);
      const rows = await loadIndex(store, owner, namespace);
      return recallFrom(rows, query);
    },
    async forget(input) {
      const owner = normalizeOwner(input.owner);
      const namespace = normalizeNamespace(input.namespace);
      const rows = await loadIndex(store, owner, namespace);
      const result = forgetIn(rows, input);
      if (result.forgotten > 0) await saveIndex(store, owner, namespace, rows);
      return result;
    },
    async list(owner, namespace) {
      const who = normalizeOwner(owner);
      const ns = normalizeNamespace(namespace);
      return (await loadIndex(store, who, ns)).filter((row) => !row.forgottenAt);
    },
  };
}

function recallFrom(rows: ShieldMemory[], query: RecallQuery): RecallHit[] {
  const owner = normalizeOwner(query.owner);
  const namespace = normalizeNamespace(query.namespace);
  const limit = Math.min(Math.max(query.limit ?? 10, 1), MEMORY_RECALL_LIMIT_MAX);
  const hits: RecallHit[] = [];
  for (const row of rows) {
    if (row.owner.toLowerCase() !== owner.toLowerCase() || row.namespace !== namespace) continue;
    if (row.forgottenAt && !query.includeForgotten) continue;
    const score = scoreMemory(row, { ...query, owner, namespace });
    if (score > 0) hits.push({ ...row, score });
  }
  hits.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
  return hits.slice(0, limit);
}

function forgetIn(rows: ShieldMemory[], input: ForgetInput): { forgotten: number; ids: string[] } {
  const owner = normalizeOwner(input.owner);
  const namespace = normalizeNamespace(input.namespace);
  const now = input.now ?? Date.now();
  const id = input.id?.trim();
  const subject = input.subject?.trim().toLowerCase();
  const kind = input.kind ? parseMemoryKind(input.kind) : undefined;
  const query = input.query?.trim().toLowerCase();
  if (!id && !subject && !kind && !query) {
    throw new MemoryStoreError('forget requires id, subject, kind, or query.');
  }
  const ids: string[] = [];
  for (const row of rows) {
    if (row.owner.toLowerCase() !== owner.toLowerCase() || row.namespace !== namespace) continue;
    if (row.forgottenAt) continue;
    if (id && row.id !== id) continue;
    if (subject && (row.subject || '').toLowerCase() !== subject) continue;
    if (kind && row.kind !== kind) continue;
    if (query && scoreMemory(row, { owner, namespace, query }) <= 0) continue;
    row.forgottenAt = now;
    ids.push(row.id);
  }
  return { forgotten: ids.length, ids };
}
