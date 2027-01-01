// In-process client. No network. Each instance is its own confirmed identity.

import { DatasetError } from './errors.js';
import {
  asBatchError,
  clone,
  coercePk,
  isListRefresh,
  normalizeOperations,
  notifyError,
  publishBatch,
  rememberDataset,
  slashResource,
} from './shared.js';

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

  async batch(operations, options = {}) {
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
    return publishBatch(this, ops, results, options.refresh);
  }

  async _readRefresh(entry) {
    const url = String(entry.url);
    const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
    if (isListRefresh(entry)) {
      let rows = [...this._ensureStore(entry.dataset.resource).values()].map(clone);
      if (query) {
        const params = new URLSearchParams(query);
        rows = rows.filter((row) => [...params.entries()].every(([key, value]) => String(row[key]) === value));
      }
      return {
        kind: 'list',
        dataset: entry.dataset,
        scope: entry.scope || entry.url,
        url: entry.url,
        rows,
        meta: { count: rows.length },
      };
    }
    const pk = recordPk(entry);
    return { kind: 'record', dataset: entry.dataset, record: await this._read(entry.dataset, pk) };
  }

  async _browse(dataset, filters, { scoped = false } = {}) {
    let rows = [...this._ensureStore(dataset.resource).values()].map(clone);
    const query = scoped ? browseQuery(filters) : '';
    if (query) {
      const params = new URLSearchParams(query);
      rows = rows.filter((row) => [...params.entries()].every(([key, value]) => String(row[key]) === value));
    }
    const url = query ? `${dataset.urlFor()}?${query}` : dataset.urlFor();
    return { rows, meta: scoped ? { count: rows.length } : null, url };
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

function browseQuery(filters) {
  if (!filters || typeof filters !== 'object' || typeof filters === 'function') return '';
  if (filters.urlsearch) return String(filters.urlsearch);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) params.set(key, value);
  return params.toString();
}

function recordPk(entry) {
  const path = String(entry.url).split('?')[0].replace(/\/?$/, '/');
  const base = String(entry.dataset.urlFor()).replace(/\/?$/, '/');
  const rest = path.startsWith(base) ? path.slice(base.length) : path;
  const pk = rest.split('/').filter(Boolean)[0];
  if (!pk) throw new DatasetError('Refresh URL did not name a record', { url: entry.url, method: 'GET' });
  return pk;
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
