// Client factory. MemoryClient keeps confirmed records in process. RESTfulClient
// talks to a host over fetch (or a stand-in transport). Both share create_dataset,
// ordinary CRUD, and batch(). A batch is one result: the host applies every
// operation or none. Successful results land in the cache before added, updated,
// or removed. A rejected batch leaves the cache unchanged and reports through
// bind('error').

import { Dataset } from './dataset.js';
import { BatchError, DatasetError } from './errors.js';

export class MemoryClient {
  constructor({ pkField = 'id', seed = {} } = {}) {
    this.pkField = pkField;
    this._datasets = new Map();
    this._store = new Map();
    this._nextId = new Map();
    this._batchSeq = 0;
    for (const [resource, rows] of Object.entries(seed)) {
      this._ensureStore(resource);
      for (const row of rows) this._writeMemory(resource, row);
    }
  }

  create_dataset(resource, options = {}) {
    return rememberDataset(this, resource, options);
  }

  async batch(operations) {
    const ops = normalizeOperations(operations);
    const snapshot = snapshotStore(this._store);
    const results = [];
    try {
      for (let index = 0; index < ops.length; index += 1) {
        const op = ops[index];
        const result = await applyMemoryOperation(this, op);
        results.push({ index, ...op, status: result.status, data: result.data });
      }
    } catch (err) {
      this._store = snapshot;
      const error = asBatchError(err, ops, results);
      notifyError(this, ops, error);
      throw error;
    }
    return commitBatch(this, ops, results);
  }

  async _browse(dataset) {
    return [...this._ensureStore(dataset.resource).values()].map(clone);
  }

  async _read(dataset, pk) {
    const row = this._ensureStore(dataset.resource).get(String(pk));
    if (!row) throw new DatasetError(`No ${dataset.resource} ${pk}`, { status: 404, url: dataset.urlFor(pk) });
    return clone(row);
  }

  async _create(dataset, data) {
    return this._writeMemory(dataset.resource, data);
  }

  async _update(dataset, pk, data) {
    const store = this._ensureStore(dataset.resource);
    const current = store.get(String(pk));
    if (!current) throw new DatasetError(`No ${dataset.resource} ${pk}`, { status: 404, url: dataset.urlFor(pk) });
    const next = { ...current, ...clone(data), [dataset.pkField]: current[dataset.pkField] };
    store.set(String(pk), next);
    return clone(next);
  }

  async _remove(dataset, pk) {
    const store = this._ensureStore(dataset.resource);
    if (!store.has(String(pk))) {
      throw new DatasetError(`No ${dataset.resource} ${pk}`, { status: 404, url: dataset.urlFor(pk) });
    }
    store.delete(String(pk));
  }

  _urlFor(resource, pk) {
    const base = slashResource(resource);
    return pk == null ? base : `${base}${pk}/`;
  }

  _ensureStore(resource) {
    const key = slashResource(resource);
    if (!this._store.has(key)) this._store.set(key, new Map());
    return this._store.get(key);
  }

  _writeMemory(resource, data) {
    const store = this._ensureStore(resource);
    const row = clone(data) || {};
    if (row[this.pkField] == null) {
      const key = slashResource(resource);
      const next = (this._nextId.get(key) || 0) + 1;
      this._nextId.set(key, next);
      row[this.pkField] = next;
    } else {
      const key = slashResource(resource);
      const numeric = Number(row[this.pkField]);
      if (Number.isFinite(numeric)) {
        this._nextId.set(key, Math.max(this._nextId.get(key) || 0, numeric));
      }
    }
    store.set(String(row[this.pkField]), row);
    return clone(row);
  }
}

export class RESTfulClient {
  constructor({
    baseURL = '/',
    batchURL = null,
    pkField = 'id',
    fetchImpl = globalThis.fetch,
    headers = {},
    credentials = 'same-origin',
  } = {}) {
    this.baseURL = baseURL;
    this.batchURL = batchURL;
    this.pkField = pkField;
    this.fetchImpl = fetchImpl;
    this.headers = headers;
    this.credentials = credentials;
    this._datasets = new Map();
    this._batchSeq = 0;
  }

  create_dataset(resource, options = {}) {
    return rememberDataset(this, resource, options);
  }

  async batch(operations) {
    const ops = normalizeOperations(operations);
    const url = this._batchUrl();
    let payload;
    try {
      payload = await this._send('POST', url, ops);
    } catch (err) {
      const error = asBatchError(err, ops, err.results || []);
      notifyError(this, ops, error);
      throw error;
    }
    const results = Array.isArray(payload?.results) ? payload.results : payload;
    if (!Array.isArray(results) || results.length !== ops.length) {
      const error = new BatchError('Batch response did not list every operation', {
        url,
        method: 'POST',
        operations: ops,
        body: payload,
      });
      notifyError(this, ops, error);
      throw error;
    }
    const normalized = results.map((result, index) => ({
      index,
      method: ops[index].method,
      url: ops[index].url,
      data: result.data ?? result,
      status: result.status ?? 200,
    }));
    return commitBatch(this, ops, normalized);
  }

  async _browse(dataset, filters) {
    const url = withQuery(dataset.urlFor(), filters);
    const payload = await this._send('GET', url);
    return listFromPayload(payload);
  }

  async _read(dataset, pk) {
    return this._send('GET', dataset.urlFor(pk));
  }

  async _create(dataset, data) {
    return this._send('POST', dataset.urlFor(), data);
  }

  async _update(dataset, pk, data) {
    return this._send('PATCH', dataset.urlFor(pk), data);
  }

  async _remove(dataset, pk) {
    await this._send('DELETE', dataset.urlFor(pk));
  }

  _urlFor(resource, pk) {
    const base = joinUrl(this.baseURL, slashResource(resource));
    return pk == null ? base : `${base}${pk}/`;
  }

  _batchUrl() {
    if (this.batchURL) return joinUrl(this.baseURL, this.batchURL);
    return joinUrl(this.baseURL, 'batch/');
  }

  async _send(method, url, body = null) {
    const headers = new Headers(this.headers);
    const init = { method, credentials: this.credentials, headers };
    if (body != null && method !== 'GET' && method !== 'HEAD') {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(body);
    }
    const response = await this.fetchImpl.call(globalThis, url, init);
    const payload = await readPayload(response);
    if (!response.ok) {
      throw new DatasetError(`HTTP ${response.status} for ${url}`, {
        status: response.status,
        url,
        method,
        body: payload,
        fields: payload?.fields ?? payload,
        form: payload?.form ?? payload?.non_field_errors ?? null,
        results: payload?.results,
        operations: payload?.operations,
      });
    }
    if (response.status === 204) return null;
    return payload;
  }
}

function rememberDataset(client, resource, options) {
  const key = slashResource(resource);
  if (!client._datasets.has(key)) {
    client._datasets.set(key, new Dataset(client, key, { pkField: options.pkField || client.pkField }));
  }
  return client._datasets.get(key);
}

function normalizeOperations(operations) {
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

async function applyMemoryOperation(client, op) {
  const target = resolveMemoryTarget(client, op.url);
  if (op.method === 'POST') {
    const data = client._writeMemory(target.resource, op.data || {});
    return { status: 201, data };
  }
  if (op.method === 'DELETE') {
    await client._remove({ resource: target.resource, urlFor: (pk) => client._urlFor(target.resource, pk) }, target.pk);
    return { status: 204, data: { [client.pkField]: coercePk(target.pk) } };
  }
  const data = await client._update(
    { resource: target.resource, pkField: client.pkField, urlFor: (pk) => client._urlFor(target.resource, pk) },
    target.pk,
    op.data || {},
  );
  return { status: 200, data };
}

function resolveMemoryTarget(client, url) {
  const path = slashResource(url);
  for (const resource of client._store.keys()) {
    if (path === resource) return { resource, pk: null };
    if (path.startsWith(resource)) {
      const rest = path.slice(resource.length).replace(/\/$/, '');
      if (rest && !rest.includes('/')) return { resource, pk: rest };
    }
  }
  const created = path.endsWith('/') ? path : `${path}/`;
  client._ensureStore(created);
  return { resource: created, pk: null };
}

function commitBatch(client, ops, results) {
  const batch = { id: ++client._batchSeq, operations: ops, results };
  const pending = [];
  for (const result of results) {
    const dataset = datasetForUrl(client, result.url);
    if (!dataset) continue;
    if (result.method === 'POST') {
      const pk = dataset._pkOf(result.data);
      dataset._records.set(String(pk), clone(result.data));
      pending.push(() => dataset._emit('added', pk, clone(result.data), {
        batch,
        type: 'added',
        previous: null,
      }));
    } else if (result.method === 'DELETE') {
      const pk = result.data?.[dataset.pkField] ?? pkFromUrl(result.url);
      const previous = dataset.peek(pk);
      dataset._records.delete(String(pk));
      pending.push(() => dataset._emit('removed', pk, previous, {
        batch,
        type: 'removed',
        previous,
      }));
    } else {
      const pk = result.data?.[dataset.pkField] ?? pkFromUrl(result.url);
      const previous = dataset.peek(pk);
      dataset._records.set(String(pk), clone(result.data));
      pending.push(() => dataset._emit('updated', pk, clone(result.data), {
        batch,
        type: 'updated',
        previous,
      }));
    }
  }
  for (const notify of pending) notify();
  return { batch: batch.id, results };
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

function notifyError(client, ops, error) {
  const seen = new Set();
  for (const op of ops) {
    const dataset = datasetForUrl(client, op.url);
    if (!dataset || seen.has(dataset)) continue;
    seen.add(dataset);
    dataset._emitError(error);
  }
}

function asBatchError(err, ops, results) {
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

function snapshotStore(store) {
  const copy = new Map();
  for (const [resource, rows] of store.entries()) {
    const next = new Map();
    for (const [pk, row] of rows.entries()) next.set(pk, clone(row));
    copy.set(resource, next);
  }
  return copy;
}

function listFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.items)) return payload.items;
  throw new DatasetError('Browse response was not a list', { body: payload });
}

async function readPayload(response) {
  if (response.status === 204) return null;
  const type = response.headers.get('content-type') || '';
  if (type.includes('json')) return response.json();
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function withQuery(url, filters) {
  if (!filters || typeof filters !== 'object' || typeof filters === 'function') return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (key === 'urlsearch') return `${url}?${value}`;
    params.set(key, value);
  }
  const query = params.toString();
  return query ? `${url}?${query}` : url;
}

function joinUrl(base, path) {
  if (/^https?:\/\//i.test(path)) return path;
  const left = String(base || '/');
  const right = String(path || '');
  if (right.startsWith('/')) {
    if (/^https?:\/\//i.test(left)) return new URL(right, left).href;
    return right;
  }
  return `${left.replace(/\/?$/, '/')}${right.replace(/^\//, '')}`;
}

function slashResource(resource) {
  const value = String(resource || '');
  if (!value) return '/';
  return value.endsWith('/') ? value : `${value}/`;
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

function coercePk(pk) {
  const numeric = Number(pk);
  return Number.isFinite(numeric) && String(numeric) === String(pk) ? numeric : pk;
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}
