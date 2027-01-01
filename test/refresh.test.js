import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RefreshError, RESTfulClient } from '../src/index.js';

test('a batch refresh publishes version 9, the final split, and both lists together', async () => {
  const host = versionedHost();
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: host.fetchImpl });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse({ payee: 'Blue Bottle', scope: 'blue-bottle' });
  await receipts.browse({ month: '2026-11', scope: 'november' });
  await lines.browse();
  assert.equal(receipts.peek(1).version, 7);
  assert.equal((await receipts.read(1)).version, 7);

  let first = null;
  receipts.bind('updated', () => {
    first = observe(receipts, lines);
  });

  const result = await client.batch(editOps(receipts, lines), { refresh: refreshList(receipts, lines) });
  assert.equal(host.posts, 1);
  assert.equal(result.results[0].data.version, 9);
  assert.deepEqual(first, {
    version: 9,
    splits: [45, 89],
    account: 89,
    blueBottle: [1],
    november: [1, 2],
    blueMeta: { count: 1, ordering: 'id' },
  });
  assert.equal(receipts.peek(1).version, 9);
  assert.equal((await receipts.read(1)).version, 9);

  const next = await receipts.update(1, { memo: 'later' });
  assert.equal(next.version, 10);
  assert.equal(receipts.peek(1).memo, 'later');
  assert.deepEqual(receipts.peek(1).splits, [45, 89]);
});

test('a failed last read leaves confirmed state unchanged and retries without another POST', async () => {
  const host = versionedHost({ failLastRead: true });
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: host.fetchImpl });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse({ payee: 'Blue Bottle', scope: 'blue-bottle' });
  await receipts.browse({ month: '2026-11', scope: 'november' });
  await lines.browse();
  const events = [];
  receipts.bind('updated', () => events.push('receipt'));
  lines.bind('updated', () => events.push('line'));
  receipts.bind('refreshed', () => events.push('list'));

  let failure = null;
  try {
    await client.batch(editOps(receipts, lines), { refresh: refreshList(receipts, lines) });
  } catch (err) {
    failure = err;
  }
  assert.equal(failure instanceof RefreshError, true);
  assert.equal(failure.saved, true);
  assert.equal(typeof failure.retry, 'function');
  assert.equal(host.posts, 1);
  assert.equal(receipts.peek(1).version, 7);
  assert.equal(lines.peek(12).account, 67);
  assert.deepEqual(receipts.snapshot('blue-bottle').rows.map((row) => row.version), [7]);
  assert.deepEqual(events, []);

  host.failLastRead = false;
  const retried = await failure.retry();
  assert.equal(host.posts, 1);
  assert.equal(retried.stale, undefined);
  assert.equal(receipts.peek(1).version, 9);
  assert.equal(lines.peek(12).account, 89);
  assert.deepEqual(receipts.snapshot('november').rows.map((row) => row.id), [1, 2]);
  assert.deepEqual(events, ['receipt', 'line', 'list', 'list']);

  const next = await receipts.update(1, { memo: 'after retry' });
  assert.equal(next.version, 10);
  assert.equal(receipts.peek(1).version, 10);
});

test('a refresh retry does not restore older state over a newer save', async () => {
  const host = versionedHost({ failLastRead: true });
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: host.fetchImpl });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse({ payee: 'Blue Bottle', scope: 'blue-bottle' });
  await lines.browse();

  let failure = null;
  try {
    await client.batch(editOps(receipts, lines), { refresh: refreshList(receipts, lines) });
  } catch (err) {
    failure = err;
  }
  assert.equal(receipts.peek(1).version, 7);

  host.failLastRead = false;
  await client.batch([
    { method: 'PATCH', url: receipts.urlFor(1), data: { memo: 'newer' } },
  ], {
    refresh: [{ dataset: receipts, url: receipts.urlFor(1) }],
  });
  assert.equal(receipts.peek(1).version, 10);
  assert.equal(receipts.peek(1).memo, 'newer');

  const retried = await failure.retry();
  assert.equal(retried.stale, true);
  assert.equal(host.posts, 2);
  assert.equal(receipts.peek(1).version, 10);
  assert.equal(receipts.peek(1).memo, 'newer');
});

test('a rejected batch with refresh leaves confirmed state unchanged', async () => {
  const host = versionedHost({ reject: true });
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: host.fetchImpl });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse({ payee: 'Blue Bottle', scope: 'blue-bottle' });
  await lines.browse();
  const events = [];
  receipts.bind('updated', () => events.push('updated'));
  await assert.rejects(() => client.batch(editOps(receipts, lines), { refresh: refreshList(receipts, lines) }));
  assert.equal(host.posts, 1);
  assert.equal(host.readsAfterWrite, 0);
  assert.equal(receipts.peek(1).version, 7);
  assert.equal(lines.peek(12).account, 67);
  assert.deepEqual(events, []);
});

test('refresh replaces one list scope and leaves the other scope intact', async () => {
  const host = versionedHost();
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: host.fetchImpl });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse({ payee: 'Blue Bottle', scope: 'blue-bottle' });
  await receipts.browse({ month: '2026-11', scope: 'november' });
  await lines.browse();
  host.listReads = 0;
  const novemberBefore = receipts.snapshot('november');

  host.receipt.payee = 'Juniper Foods';
  await client.batch([
    { method: 'PATCH', url: receipts.urlFor(1), data: { payee: 'Juniper Foods' } },
  ], {
    refresh: [
      { dataset: receipts, url: receipts.urlFor(1) },
      { dataset: receipts, url: `${receipts.urlFor()}?payee=Blue%20Bottle`, scope: 'blue-bottle' },
    ],
  });

  assert.deepEqual(receipts.snapshot('blue-bottle').rows.map((row) => row.id), []);
  assert.deepEqual(receipts.snapshot('blue-bottle').meta, { count: 0, ordering: 'id' });
  assert.deepEqual(receipts.snapshot('november'), novemberBefore);
  assert.equal(host.listReads, 1);
});

function observe(receipts, lines) {
  return {
    version: receipts.peek(1).version,
    splits: receipts.peek(1).splits,
    account: lines.peek(12).account,
    blueBottle: receipts.snapshot('blue-bottle').rows.map((row) => row.id),
    november: receipts.snapshot('november').rows.map((row) => row.id),
    blueMeta: receipts.snapshot('blue-bottle').meta,
  };
}

function editOps(receipts, lines) {
  return [
    { method: 'PATCH', url: receipts.urlFor(1), data: { memo: 'evening' } },
    { method: 'PATCH', url: lines.urlFor(12), data: { account: 89 } },
  ];
}

function refreshList(receipts, lines) {
  return [
    { dataset: receipts, url: receipts.urlFor(1) },
    { dataset: lines, url: lines.urlFor(12) },
    { dataset: receipts, url: `${receipts.urlFor()}?payee=Blue%20Bottle`, scope: 'blue-bottle' },
    { dataset: receipts, url: `${receipts.urlFor()}?month=2026-11`, scope: 'november' },
  ];
}

function versionedHost({ failLastRead = false, reject = false } = {}) {
  const receipt = {
    id: 1,
    version: 7,
    memo: 'morning',
    payee: 'Blue Bottle',
    month: '2026-11',
    splits: [45, 67],
  };
  const other = {
    id: 2,
    version: 1,
    memo: 'paper',
    payee: 'Office Depot',
    month: '2026-11',
    splits: [20],
  };
  const line = { id: 12, receipt: 1, account: 67, amount: '0.50' };
  const host = {
    receipt,
    posts: 0,
    listReads: 0,
    readsAfterWrite: 0,
    failLastRead,
    reject,
  };

  host.fetchImpl = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const parsed = new URL(String(url), 'http://dataset.test');
    const path = parsed.pathname;
    if (method === 'POST' && path.endsWith('/batch/')) {
      host.posts += 1;
      if (host.reject) return json(400, { form: ['rejected'] });
      const ops = JSON.parse(init.body);
      const results = ops.map((op, index) => apply(op, index));
      return json(200, { results });
    }
    if (method === 'PATCH' && path.endsWith('/receipts/1/')) {
      const body = JSON.parse(init.body);
      receipt.memo = body.memo ?? receipt.memo;
      receipt.payee = body.payee ?? receipt.payee;
      receipt.version += 1;
      return json(200, receipt);
    }
    if (method === 'GET') {
      if (host.posts) host.readsAfterWrite += 1;
      if (path.endsWith('/receipts/1/')) return json(200, receipt);
      if (path.endsWith('/lines/12/')) return json(200, line);
      if (path.endsWith('/receipts/') || path.endsWith('/lines/')) {
        if (path.endsWith('/receipts/')) host.listReads += 1;
        const rows = path.endsWith('/lines/')
          ? [line]
          : [receipt, other].filter((row) => matches(row, parsed.searchParams));
        if (host.failLastRead && host.posts && parsed.searchParams.get('month') === '2026-11') {
          return json(500, { form: ['list failed'] });
        }
        return json(200, { count: rows.length, ordering: 'id', results: rows });
      }
    }
    return json(404, { form: ['missing'] });
  };

  function apply(op, index) {
    if (String(op.url).includes('/receipts/1')) {
      receipt.memo = op.data.memo ?? receipt.memo;
      receipt.payee = op.data.payee ?? receipt.payee;
      receipt.version += 1;
      return { index, method: op.method, url: op.url, status: 200, data: structuredClone({ ...receipt, splits: [45, 67] }) };
    }
    line.account = op.data.account;
    receipt.splits = [45, 89];
    receipt.version += 1;
    return { index, method: op.method, url: op.url, status: 200, data: structuredClone(line) };
  }

  return host;
}

function matches(row, params) {
  for (const [key, value] of params.entries()) {
    if (String(row[key]) !== value) return false;
  }
  return true;
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
