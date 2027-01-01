// One resource on one client. Callers that share a client and a resource
// share this object, its confirmed cache, and its event stream.

export class Dataset {
  constructor(client, resource, { pkField = 'id' } = {}) {
    this.client = client;
    this.resource = resource;
    this.pkField = pkField;
    this._records = new Map();
    this._snapshots = new Map();
    this._listeners = new Map();
  }

  async browse(filters = null) {
    const scope = filters && typeof filters === 'object' && filters.scope != null
      ? String(filters.scope)
      : null;
    const query = scope ? omitScope(filters) : filters;
    const listed = await this.client._browse(this, query, { scoped: Boolean(scope) });
    const rows = Array.isArray(listed) ? listed : listed.rows;
    if (scope) {
      const snapshot = {
        scope,
        url: listed.url || this.urlFor(),
        rows: rows.map(clone),
        meta: listed.meta == null ? null : clone(listed.meta),
      };
      this._snapshots.set(scope, snapshot);
      noteWrites(this.client, [scopeWriteKey(this, scope)]);
      return rows.map(clone);
    }
    const list = [];
    const keys = [];
    for (const row of rows) {
      const pk = this._pkOf(row);
      this._records.set(String(pk), clone(row));
      keys.push(recordWriteKey(this, pk));
      if (!query || matchFilters(row, query)) list.push(clone(row));
    }
    noteWrites(this.client, keys);
    return list;
  }

  snapshot(scope) {
    const snap = this._snapshots.get(String(scope));
    return snap ? clone(snap) : null;
  }

  async read(pk) {
    const key = String(pk);
    if (this._records.has(key)) return clone(this._records.get(key));
    const row = await this.client._read(this, pk);
    this._records.set(key, clone(row));
    return clone(row);
  }

  peek(pk) {
    const row = this._records.get(String(pk));
    return row ? clone(row) : null;
  }

  cached() {
    return [...this._records.values()].map(clone);
  }

  async create(data) {
    const row = await this.client._create(this, data);
    this._applyAdded(row, { batch: null });
    return clone(row);
  }

  async update(pk, data) {
    const previous = this.peek(pk);
    const row = await this.client._update(this, pk, data);
    this._applyUpdated(pk, row, previous, { batch: null });
    return clone(row);
  }

  async remove(pk) {
    const previous = this.peek(pk) || await this.read(pk);
    await this.client._remove(this, pk);
    this._applyRemoved(pk, previous, { batch: null });
    return clone(previous);
  }

  bind(type, fn) {
    if (typeof fn !== 'function') throw new TypeError('bind needs a function');
    const list = this._listeners.get(type) || [];
    list.push(fn);
    this._listeners.set(type, list);
    return () => this.unbind(type, fn);
  }

  unbind(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    this._listeners.set(type, list.filter((entry) => entry !== fn));
  }

  urlFor(pk = null) {
    return this.client._urlFor(this.resource, pk);
  }

  _pkOf(row) {
    if (row == null || row[this.pkField] == null) {
      throw new DatasetMissingPk(this.resource);
    }
    return row[this.pkField];
  }

  _applyAdded(row, event) {
    const pk = this._pkOf(row);
    this._records.set(String(pk), clone(row));
    noteWrites(this.client, [recordWriteKey(this, pk)]);
    this._emit('added', pk, clone(row), { ...event, type: 'added', previous: null });
  }

  _applyUpdated(pk, row, previous, event) {
    this._records.set(String(pk), clone(row));
    noteWrites(this.client, [recordWriteKey(this, pk)]);
    this._emit('updated', pk, clone(row), {
      ...event,
      type: 'updated',
      previous: previous ? clone(previous) : null,
    });
  }

  _applyRemoved(pk, previous, event) {
    this._records.delete(String(pk));
    noteWrites(this.client, [recordWriteKey(this, pk)]);
    this._emit('removed', pk, previous ? clone(previous) : null, {
      ...event,
      type: 'removed',
      previous: previous ? clone(previous) : null,
    });
  }

  _emit(type, pk, record, event) {
    for (const fn of this._listeners.get(type) || []) fn(pk, record, event);
    for (const fn of this._listeners.get('*') || []) fn(pk, record, event);
  }

  _emitError(error) {
    for (const fn of this._listeners.get('error') || []) fn(error);
  }
}

class DatasetMissingPk extends Error {
  constructor(resource) {
    super(`Record in ${resource} has no primary key`);
    this.name = 'DatasetMissingPk';
  }
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function matchFilters(row, filters) {
  if (typeof filters === 'function') return filters(row);
  return Object.entries(filters).every(([key, value]) => row[key] === value);
}

function omitScope(filters) {
  const query = { ...filters };
  delete query.scope;
  return query;
}

export function recordWriteKey(dataset, pk) {
  return `record:${dataset.resource}#${pk}`;
}

export function scopeWriteKey(dataset, scope) {
  return `scope:${dataset.resource}#${scope}`;
}

export function noteWrites(client, keys) {
  if (!client || !keys?.length) return;
  if (!client._writeGen) client._writeGen = new Map();
  for (const key of keys) {
    client._writeGen.set(key, (client._writeGen.get(key) || 0) + 1);
  }
}

export function captureWrites(client, keys) {
  const gen = client._writeGen || new Map();
  const captured = new Map();
  for (const key of keys) captured.set(key, gen.get(key) || 0);
  return captured;
}

export function writesChanged(client, captured) {
  const gen = client._writeGen || new Map();
  for (const [key, value] of captured.entries()) {
    if ((gen.get(key) || 0) !== value) return true;
  }
  return false;
}
