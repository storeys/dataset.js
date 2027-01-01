import {
  Dataset,
  captureWrites,
  noteWrites,
  recordWriteKey,
  scopeWriteKey,
  writesChanged,
} from './dataset.js';
import { BatchError, RefreshError } from './errors.js';

export function rememberDataset(client, resource, options) {
  const key = slashResource(resource);
  if (!client._datasets.has(key)) {
    client._datasets.set(key, new Dataset(client, key, { pkField: options.pkField || client.pkField }));
  }
  return client._datasets.get(key);
}

export function normalizeOperations(operations) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new TypeError('batch needs a non-empty array of operations');
  }
  return operations.map((op, index) => {
    const method = String(op.method || '').toUpperCase();
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
      throw new TypeError(`batch operation ${index} needs POST, PATCH, PUT, or DELETE`);
    }
    if (!op.url) throw new TypeError(`batch operation ${index} needs a url`);
    return { method, url: String(op.url), data: op.data ?? null };
  });
}

export function normalizeRefresh(refresh) {
  if (refresh == null) return [];
  if (!Array.isArray(refresh)) throw new TypeError('batch refresh must be a list');
  return refresh.map((entry, index) => {
    if (!entry?.dataset || !entry.url) {
      throw new TypeError(`refresh ${index} needs a dataset and a url`);
    }
    return {
      dataset: entry.dataset,
      url: String(entry.url),
      scope: entry.scope == null ? null : String(entry.scope),
    };
  });
}

export function isListRefresh(entry) {
  if (entry.scope != null) return true;
  return refreshPath(entry.url) === refreshPath(entry.dataset.urlFor());
}

function refreshPath(url) {
  const raw = String(url || '');
  const path = /^https?:\/\//i.test(raw) ? new URL(raw).pathname : raw.split('?')[0];
  return path.replace(/\/?$/, '/');
}

export function commitBatch(client, ops, results, refreshed = []) {
  const staged = stageBatch(client, results, refreshed);
  const batch = { id: ++client._batchSeq, operations: ops, results: staged.results };
  for (const write of staged.records) {
    if (write.remove) write.dataset._records.delete(String(write.pk));
    else write.dataset._records.set(String(write.pk), clone(write.record));
  }
  for (const snap of staged.snapshots) {
    snap.dataset._snapshots.set(snap.scope, clone(snap.value));
  }
  client._publishSeq = (client._publishSeq || 0) + 1;
  noteWrites(client, [
    ...staged.records.map((write) => recordWriteKey(write.dataset, write.pk)),
    ...staged.snapshots.map((snap) => scopeWriteKey(snap.dataset, snap.scope)),
  ]);
  for (const event of staged.events) {
    event.dataset._emit(event.type, event.pk, clone(event.record), {
      batch,
      type: event.type,
      previous: event.previous,
    });
  }
  for (const snap of staged.snapshots) {
    snap.dataset._emit('refreshed', snap.scope, clone(snap.value), {
      batch,
      type: 'refreshed',
      previous: snap.previous,
    });
  }
  return { batch: batch.id, results: staged.results, refresh: staged.snapshots.map((snap) => clone(snap.value)) };
}

export async function publishBatch(client, ops, results, refresh) {
  const requests = normalizeRefresh(refresh);
  if (!requests.length) return commitBatch(client, ops, results);
  const keys = publishWriteKeys(client, ops, results, requests);
  const writes = captureWrites(client, keys.records);
  const scopes = captureWrites(client, keys.scopes);
  try {
    let refreshed = await readRefresh(client, requests);
    if (writesChanged(client, writes)) {
      throw new RefreshError('Saved, but a newer confirmation superseded this refresh', {
        method: 'GET',
        retry: () => retryRefresh(client, ops, results, requests, writes, scopes),
      });
    }
    if (writesChanged(client, scopes)) refreshed = await readRefresh(client, requests);
    if (writesChanged(client, writes)) {
      throw new RefreshError('Saved, but a newer confirmation superseded this refresh', {
        method: 'GET',
        retry: () => retryRefresh(client, ops, results, requests, writes, scopes),
      });
    }
    return commitBatch(client, ops, results, refreshed);
  } catch (err) {
    if (err instanceof RefreshError) {
      notifyError(client, ops, err);
      throw err;
    }
    const error = new RefreshError(err?.message || 'Saved, but refresh failed', {
      status: err?.status ?? null,
      url: err?.url ?? null,
      method: 'GET',
      body: err?.body ?? null,
      retry: () => retryRefresh(client, ops, results, requests, writes, scopes),
    });
    notifyError(client, ops, error);
    throw error;
  }
}

async function retryRefresh(client, ops, results, requests, writes, scopes) {
  if (writesChanged(client, writes)) {
    return { batch: null, results: [], refresh: [], stale: true };
  }
  try {
    let refreshed = await readRefresh(client, requests);
    if (writesChanged(client, writes)) {
      return { batch: null, results: [], refresh: [], stale: true };
    }
    if (writesChanged(client, scopes)) refreshed = await readRefresh(client, requests);
    if (writesChanged(client, writes)) {
      return { batch: null, results: [], refresh: [], stale: true };
    }
    return commitBatch(client, ops, results, refreshed);
  } catch (err) {
    if (err instanceof RefreshError) throw err;
    throw new RefreshError(err?.message || 'Saved, but refresh failed', {
      status: err?.status ?? null,
      url: err?.url ?? null,
      method: 'GET',
      body: err?.body ?? null,
      retry: () => retryRefresh(client, ops, results, requests, writes, scopes),
    });
  }
}

function publishWriteKeys(client, ops, results, requests) {
  const records = new Set();
  const scopes = new Set();
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    const dataset = datasetForUrl(client, op.url);
    if (!dataset) continue;
    const pk = op.method === 'POST'
      ? results[index]?.data?.[dataset.pkField]
      : (results[index]?.data?.[dataset.pkField] ?? pkFromUrl(op.url));
    if (pk != null) records.add(recordWriteKey(dataset, pk));
  }
  for (const request of requests) {
    if (isListRefresh(request)) {
      scopes.add(scopeWriteKey(request.dataset, request.scope || request.url));
    } else {
      const pk = refreshRecordPk(request);
      if (pk != null) records.add(recordWriteKey(request.dataset, pk));
    }
  }
  return { records: [...records], scopes: [...scopes] };
}

function refreshRecordPk(entry) {
  const path = refreshPath(entry.url);
  const base = refreshPath(entry.dataset.urlFor());
  const rest = path.startsWith(base) ? path.slice(base.length) : path;
  const pk = rest.split('/').filter(Boolean)[0];
  return pk == null ? null : coercePk(pk);
}

async function readRefresh(client, requests) {
  const refreshed = [];
  for (const request of requests) {
    refreshed.push(await client._readRefresh(request));
  }
  return refreshed;
}

function stageBatch(client, results, refreshed) {
  const records = new Map();
  const events = [];
  const finalResults = results.map((result) => ({ ...result, data: clone(result.data) }));

  for (const result of finalResults) {
    const dataset = datasetForUrl(client, result.url);
    if (!dataset) continue;
    if (result.method === 'POST') {
      const pk = dataset._pkOf(result.data);
      remember(records, dataset, pk, result.data, false);
    } else if (result.method === 'DELETE') {
      const pk = result.data?.[dataset.pkField] ?? pkFromUrl(result.url);
      remember(records, dataset, pk, null, true);
    } else {
      if (!isRecord(result.data, dataset.pkField)) {
        throw new TypeError(`batch ${result.method} ${result.url} needs a confirmed record`);
      }
      remember(records, dataset, result.data[dataset.pkField], result.data, false);
    }
  }

  const snapshots = [];
  for (const item of refreshed) {
    if (item.kind === 'record') {
      const pk = item.dataset._pkOf(item.record);
      remember(records, item.dataset, pk, item.record, false);
      for (const result of finalResults) {
        if (result.method === 'DELETE') continue;
        const dataset = datasetForUrl(client, result.url);
        if (dataset === item.dataset && String(result.data?.[dataset.pkField]) === String(pk)) {
          result.data = clone(item.record);
        }
      }
    } else {
      const previous = item.dataset.snapshot(item.scope);
      snapshots.push({
        dataset: item.dataset,
        scope: item.scope,
        previous,
        value: {
          scope: item.scope,
          url: item.url,
          rows: item.rows.map(clone),
          meta: clone(item.meta),
        },
      });
      // Projection rows stay in the snapshot. Canonical records change only
      // when that record is refreshed as a record.
    }
  }

  for (const result of finalResults) {
    const dataset = datasetForUrl(client, result.url);
    if (!dataset) continue;
    if (result.method === 'POST') {
      const pk = dataset._pkOf(result.data);
      const record = records.get(recordKey(dataset, pk))?.record ?? result.data;
      events.push({ dataset, type: 'added', pk, record, previous: null });
    } else if (result.method === 'DELETE') {
      const pk = result.data?.[dataset.pkField] ?? pkFromUrl(result.url);
      events.push({ dataset, type: 'removed', pk, record: dataset.peek(pk), previous: dataset.peek(pk) });
    } else {
      const pk = result.data[dataset.pkField];
      const record = records.get(recordKey(dataset, pk))?.record ?? result.data;
      events.push({ dataset, type: 'updated', pk, record, previous: dataset.peek(pk) });
    }
  }

  for (const item of refreshed) {
    if (item.kind !== 'record') continue;
    const pk = item.dataset._pkOf(item.record);
    const already = events.some((event) => event.dataset === item.dataset && String(event.pk) === String(pk));
    if (already) continue;
    const previous = item.dataset.peek(pk);
    events.push({
      dataset: item.dataset,
      type: previous ? 'updated' : 'added',
      pk,
      record: item.record,
      previous,
    });
  }

  return { records: [...records.values()], events, snapshots, results: finalResults };
}

function remember(records, dataset, pk, record, remove) {
  records.set(recordKey(dataset, pk), {
    dataset,
    pk,
    record: record == null ? null : clone(record),
    remove,
  });
}

function recordKey(dataset, pk) {
  return `${dataset.resource}#${pk}`;
}

export function notifyError(client, ops, error) {
  const seen = new Set();
  for (const op of ops) {
    const dataset = datasetForUrl(client, op.url);
    if (!dataset || seen.has(dataset)) continue;
    seen.add(dataset);
    dataset._emitError(error);
  }
}

export function asBatchError(err, ops, results) {
  if (err instanceof BatchError) return err;
  return new BatchError(err?.message || 'Batch rejected', {
    status: err?.status ?? null,
    url: err?.url ?? null,
    method: err?.method ?? 'POST',
    body: err?.body ?? null,
    fields: err?.fields ?? null,
    form: err?.form ?? null,
    operations: ops,
    results,
  });
}

export function slashResource(resource) {
  const value = String(resource || '');
  if (!value) return '/';
  return value.endsWith('/') ? value : `${value}/`;
}

export function clone(value) {
  return value == null ? value : structuredClone(value);
}

export function isRecord(value, pkField = 'id') {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && value[pkField] != null,
  );
}

export function writePayload(result, pkField = 'id') {
  if (isRecord(result?.data, pkField)) return result.data;
  if (isRecord(result, pkField) && !isWriteEnvelope(result)) return result;
  return null;
}

function isWriteEnvelope(result) {
  return result.method != null || result.index != null || (result.status != null && result.url != null);
}

export function coercePk(pk) {
  const numeric = Number(pk);
  return Number.isFinite(numeric) && String(numeric) === String(pk) ? numeric : pk;
}

function datasetForUrl(client, url) {
  const path = stripBase(url, client.baseURL);
  let best = null;
  for (const dataset of client._datasets.values()) {
    const resource = stripBase(dataset.resource, client.baseURL);
    if (path === resource || path.startsWith(resource)) {
      if (!best || resource.length > stripBase(best.resource, client.baseURL).length) best = dataset;
    }
  }
  if (best) return best;
  const resource = collectionFromUrl(path);
  return client.create_dataset(resource);
}

function stripBase(url, baseURL) {
  let path = String(url || '');
  if (/^https?:\/\//i.test(path)) path = new URL(path).pathname;
  if (baseURL && path.startsWith(baseURL)) path = path.slice(baseURL.length);
  return slashResource(path.replace(/^\//, ''));
}

function collectionFromUrl(path) {
  const parts = slashResource(path).split('/').filter(Boolean);
  if (parts.length === 0) return '/';
  if (parts.length === 1) return `${parts[0]}/`;
  return `${parts.slice(0, -1).join('/')}/`;
}

function pkFromUrl(url) {
  const parts = String(url).split('/').filter(Boolean);
  return coercePk(parts[parts.length - 1]);
}
