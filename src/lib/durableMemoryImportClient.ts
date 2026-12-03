export type ImportDomain =
  | 'memories'
  | 'profiles'
  | 'jokes'
  | 'personality'
  | 'episodes'
  | 'channel_notes'
  | 'links';

export interface UnifiedMemoryImportEntry {
  channel: string;
  autoMemory?: {
    memories?: unknown[];
    profiles?: unknown[];
    jokes?: unknown[];
    personality?: Record<string, unknown> | null;
    links?: unknown[];
  };
  ltm?: {
    longTermMemory?: string;
    pinnedMemories?: Array<Record<string, unknown>>;
    goldenMemoryId?: string | null;
    links?: unknown[];
  };
  episodicMemory?: { episodes?: unknown[] };
}

export interface ImportManifestDomain {
  domain: ImportDomain;
  recordCount: number;
  chunkCount: number;
  checksum: string;
}

export interface ClientImportManifest {
  schemaVersion: 1;
  importId: string;
  idempotencyKey: string;
  sourceDatabase: 'madchatter-unified-export';
  sourceVersion: 2;
  sourceChannel: string;
  domains: ImportManifestDomain[];
}

export interface BuiltMemoryImportPlan {
  manifest: ClientImportManifest;
  records: Record<ImportDomain, unknown[]>;
  chunks: Record<ImportDomain, unknown[][]>;
}

export interface ImportApiBatchState {
  id: string;
  importId: string;
  domain: ImportDomain;
  status: string;
  sourceCount: number;
  expectedChunkCount: number;
  uploadedChunkCount: number;
  appliedChunkCount: number;
  acceptedCount: number;
  skippedCount: number;
  conflictCount: number;
  manifestChecksum: string;
  preview: Record<string, unknown> | null;
  chunks: Array<{
    index: number;
    checksum: string;
    recordCount: number;
    status: string;
    acceptedCount: number;
    skippedCount: number;
    conflictCount: number;
  }>;
}

export interface ImportApiResult {
  schemaVersion: 1;
  importId: string;
  channel: string;
  batches: ImportApiBatchState[];
}

export class DurableMemoryImportClientError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'DurableMemoryImportClientError';
    this.code = code;
    this.status = status;
  }
}

const DOMAINS: readonly ImportDomain[] = [
  'memories', 'profiles', 'jokes', 'personality', 'episodes', 'channel_notes', 'links',
];
const MAX_CHUNK_RECORDS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) result[key] = canonicalValue(value[key]);
  return result;
}

export function canonicalImportJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export async function checksumImportValue(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalImportJson(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  throw new Error('secure_random_uuid_unavailable');
}

function withoutTransientData(value: unknown, depth = 0): unknown {
  if (depth > 12) throw new Error('legacy_memory_nesting_too_deep');
  if (Array.isArray(value)) return value.map((item) => withoutTransientData(item, depth + 1));
  if (!isRecord(value)) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
    return undefined;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (/token|secret|api.?key|authorization|transcript|screenshot|imageurl|access.?token|refresh.?token/i.test(key)) continue;
    const safe = withoutTransientData(child, depth + 1);
    if (safe !== undefined) clean[key] = safe;
  }
  return clean;
}

function safeArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value.map((item) => withoutTransientData(item)) : [];
}

export async function buildMemoryImportPlan(
  entry: UnifiedMemoryImportEntry,
  importId = createUuid(),
  idempotencyKey = createUuid(),
): Promise<BuiltMemoryImportPlan> {
  if (!isRecord(entry) || typeof entry.channel !== 'string' || !entry.channel.trim() ||
      entry.channel.trim().length > 100) {
    throw new Error('invalid_unified_export_channel');
  }
  const autoMemory = isRecord(entry.autoMemory) ? entry.autoMemory : {};
  const ltm = isRecord(entry.ltm) ? entry.ltm : {};
  const episodicMemory = isRecord(entry.episodicMemory) ? entry.episodicMemory : {};
  const pinned = safeArray(ltm.pinnedMemories).filter(isRecord).map((item) => ({
    id: item.id,
    type: item.type,
    content: item.content,
    label: item.label,
    timestamp: item.timestamp,
  }));

  const records: Record<ImportDomain, unknown[]> = {
    memories: safeArray(autoMemory.memories),
    profiles: safeArray(autoMemory.profiles),
    jokes: safeArray(autoMemory.jokes),
    personality: isRecord(autoMemory.personality) ? [withoutTransientData(autoMemory.personality)] : [],
    episodes: safeArray(episodicMemory.episodes),
    channel_notes: [{
      longTermMemory: typeof ltm.longTermMemory === 'string' ? ltm.longTermMemory : '',
      pinnedMemories: pinned,
      goldenMemoryId: typeof ltm.goldenMemoryId === 'string' ? ltm.goldenMemoryId : null,
    }],
    links: safeArray(ltm.links ?? autoMemory.links),
  };

  const chunks = {} as Record<ImportDomain, unknown[][]>;
  const domains: ImportManifestDomain[] = [];
  for (const domain of DOMAINS) {
    const domainRecords = records[domain];
    const domainChunks: unknown[][] = [];
    for (let offset = 0; offset < domainRecords.length; offset += MAX_CHUNK_RECORDS) {
      domainChunks.push(domainRecords.slice(offset, offset + MAX_CHUNK_RECORDS));
    }
    chunks[domain] = domainChunks;
    domains.push({
      domain,
      recordCount: domainRecords.length,
      chunkCount: domainChunks.length,
      checksum: await checksumImportValue(domainRecords),
    });
  }

  return {
    manifest: {
      schemaVersion: 1,
      importId,
      idempotencyKey,
      sourceDatabase: 'madchatter-unified-export',
      sourceVersion: 1,
      sourceChannel: entry.channel.trim().toLowerCase(),
      domains,
    },
    records,
    chunks,
  };
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = isRecord(body) && isRecord(body.error) ? body.error : {};
    throw new DurableMemoryImportClientError(
      typeof error.code === 'string' ? error.code : 'request_failed',
      response.status,
      typeof error.message === 'string' ? error.message : 'Memory import request failed',
    );
  }
  return body as T;
}

export async function uploadMemoryImportPlan(
  plan: BuiltMemoryImportPlan,
  onProgress?: (progress: { domain: ImportDomain; uploadedChunks: number; totalChunks: number }) => void,
): Promise<ImportApiResult> {
  let state = await requestJson<ImportApiResult>('/api/v1/memory/imports', {
    method: 'POST',
    body: JSON.stringify(plan.manifest),
  });

  // Replay only batches that are still accepting chunks. Immutable chunk IDs
  // and checksums make retry safe if the browser closed after a response was lost.
  for (const domain of DOMAINS) {
    const batch = state.batches.find((item) => item.domain === domain);
    if (!batch || !['created', 'uploading', 'paused'].includes(batch.status)) continue;
    const domainChunks = plan.chunks[domain];
    for (let index = 0; index < domainChunks.length; index++) {
      await requestJson<ImportApiBatchState>(
        '/api/v1/memory/imports/' + encodeURIComponent(plan.manifest.importId) + '/' +
          domain + '/chunks/' + index,
        { method: 'PUT', body: JSON.stringify({ records: domainChunks[index] }) },
      );
      onProgress?.({ domain, uploadedChunks: index + 1, totalChunks: domainChunks.length });
    }
  }

  state = await readMemoryImport(plan.manifest.importId);
  for (const domain of DOMAINS) {
    const batch = state.batches.find((item) => item.domain === domain);
    if (!batch || !['created', 'uploading', 'uploaded', 'paused'].includes(batch.status)) continue;
    await requestJson<ImportApiBatchState>(
      '/api/v1/memory/imports/' + encodeURIComponent(plan.manifest.importId) + '/' + domain + '/preview',
      { method: 'POST', body: '{}' },
    );
  }
  return readMemoryImport(plan.manifest.importId);
}
export function applyMemoryImport(importId: string): Promise<ImportApiResult> {
  return requestJson('/api/v1/memory/imports/' + encodeURIComponent(importId) + '/apply', {
    method: 'POST', body: '{}',
  });
}

export function verifyMemoryImport(importId: string): Promise<ImportApiResult> {
  return requestJson('/api/v1/memory/imports/' + encodeURIComponent(importId) + '/verify', {
    method: 'POST', body: '{}',
  });
}

export function rollbackMemoryImport(importId: string): Promise<ImportApiResult> {
  return requestJson('/api/v1/memory/imports/' + encodeURIComponent(importId) + '/rollback', {
    method: 'POST', body: '{}',
  });
}

export async function readMemoryImport(importId: string): Promise<ImportApiResult> {
  return requestJson('/api/v1/memory/imports/' + encodeURIComponent(importId));
}

export async function exportMemoryDomain(domain: ImportDomain): Promise<unknown[]> {
  const records: unknown[] = [];
  let cursor: string | null = null;
  do {
    const path = '/api/v1/memory/export/' + domain + '?limit=100' +
      (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const page = await requestJson<{ records: unknown[]; nextCursor: string | null }>(path);
    if (!Array.isArray(page.records)) throw new Error('invalid_memory_export_response');
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}
