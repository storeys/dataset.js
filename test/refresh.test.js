import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MemoryClient, RefreshError, RESTfulClient } from '../src/index.js';

test('a batch refresh publishes version 9, the final split, and both lists together', async () => {
  const host = versionedHost();
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: host.fetchImpl });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse({ payee: 'Blue Bottle', scope: 'blue-bottle' });
  await receipts.browse({ month: '2026-11', scope: 'november' });
  await lines.browse();
  await receipts.read(1);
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
  await receipts.read(1);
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
  await receipts.read(1);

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
  await receipts.read(1);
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

test('a canonical detail URL with a query is a record, not a list', async () => {
  for (const kind of ['rest', 'memory']) {
    const client = queryClient(kind);
    const txns = client.create_dataset('txns/');
    await txns.browse();
    const detail = `${txns.urlFor(1)}register-detail/?company=2`;
    const result = await client.batch([
      { method: 'PATCH', url: txns.urlFor(1), data: { version: 9, lines: [] } },
    ], {
      refresh: [{ dataset: txns, url: detail }],
    });
    assert.equal(result.refresh.length, 0);
    assert.equal(txns.peek(1).version, 9);
    assert.deepEqual(txns.peek(1).lines, []);
    assert.equal(client.seenDetail, detail);
  }
});

test('a failed detail refresh with a query retries as a record and keeps the query', async () => {
  const client = queryClient('rest', { failFirstDetail: true });
  const txns = client.create_dataset('txns/');
  await txns.browse();
  const detail = `${txns.urlFor(1)}register-detail/?company=2`;
  let failure = null;
  try {
    await client.batch([
      { method: 'PATCH', url: txns.urlFor(1), data: { version: 9, lines: [] } },
    ], { refresh: [{ dataset: txns, url: detail }] });
  } catch (err) {
    failure = err;
  }
  assert.equal(failure instanceof RefreshError, true);
  assert.equal(failure.saved, true);
  assert.equal(txns.peek(1).version, 7);
  const retried = await failure.retry();
  assert.equal(retried.stale, undefined);
  assert.equal(txns.peek(1).version, 9);
  assert.deepEqual(txns.peek(1).lines, []);
  assert.deepEqual(client.detailGets, [detail, detail]);
});

test('query parameters do not decide list versus detail identity', async () => {
  const cases = [
    { url: (txns) => `${txns.urlFor(1)}?company=2`, list: false },
    { url: (txns) => `${txns.urlFor(1)}?company=2&month=2026-11`, list: false },
    { url: (txns) => `${txns.urlFor(1)}register-detail/?status=open`, list: false },
    { url: (txns) => `${txns.urlFor()}?company=2`, list: true },
    { url: (txns) => `${txns.urlFor()}?status=open&company=2`, list: true },
    { url: (txns) => `${txns.urlFor()}?company=2`, list: true, scope: 'forced-list' },
  ];
  for (const kind of ['rest', 'memory']) {
    for (const item of cases) {
      const client = queryClient(kind);
      const txns = client.create_dataset('txns/');
      await txns.browse();
      const url = item.url(txns);
      const refresh = item.scope
        ? [{ dataset: txns, url, scope: item.scope }]
        : [{ dataset: txns, url }];
      await client.batch([
        { method: 'PATCH', url: txns.urlFor(1), data: { version: 9, lines: [] } },
      ], { refresh });
      assert.equal(client.seenDetail, url);
      if (item.list) {
        const scope = item.scope || url;
        assert.equal(txns.snapshot(scope).url, url);
        assert.deepEqual(txns.snapshot(scope).rows.map((row) => row.id), [1, 2]);
      } else {
        assert.equal(txns.peek(1).version, 9);
        assert.deepEqual(txns.peek(1).lines, []);
      }
    }
  }
});

test('canonical detail query and scoped heterogeneous lists publish with envelope metadata', async () => {
  for (const kind of ['rest', 'memory']) {
    const client = queryClient(kind);
    const txns = client.create_dataset('txns/');
    await txns.browse();
    await txns.read(2);
    const detail = `${txns.urlFor(1)}register-detail/?company=2`;
    let first = null;
    txns.bind('updated', () => {
      first = {
        detail: txns.peek(1),
        other: txns.peek(2),
        company: txns.snapshot('company-2'),
        open: txns.snapshot('open'),
      };
    });
    await client.batch([
      { method: 'PATCH', url: txns.urlFor(1), data: { version: 9, lines: [] } },
    ], {
      refresh: [
        { dataset: txns, url: detail },
        { dataset: txns, url: `${txns.urlFor()}?company=2`, scope: 'company-2' },
        { dataset: txns, url: `${txns.urlFor()}?status=open`, scope: 'open' },
      ],
    });
    assert.equal(client.seenDetail, `${txns.urlFor()}?status=open`);
    assert.equal(first.detail.version, 9);
    assert.deepEqual(first.detail.lines, []);
    assert.deepEqual(first.other.lines, [45, 67]);
    assert.equal(first.other.version, 3);
    assert.equal(first.company.meta.count, 2);
    assert.equal(first.open.meta.count, 2);
    if (kind === 'rest') {
      assert.deepEqual(first.company.meta, { count: 2, ordering: 'id', company: '2' });
      assert.deepEqual(first.company.rows, [
        { id: 1, title: 'txn', company: 2, status: 'open' },
        { id: 2, title: 'other', company: 2, status: 'open', kind: 'note' },
      ]);
      assert.equal(first.open.meta.status, 'open');
      assert.equal(first.open.rows[1].kind, 'note');
      assert.equal(first.company.rows[0].version, undefined);
    } else {
      assert.equal(first.company.rows[1].kind, 'note');
      assert.deepEqual(first.company.rows[1].lines, [45, 67]);
    }
    assert.deepEqual(txns.peek(2).lines, [45, 67]);
    assert.equal(txns.peek(2).version, 3);
  }
});

test('a delayed refresh GET cannot publish an older version after a newer save', async () => {
  for (const kind of ['rest', 'memory']) {
    for (const newer of ['batch', 'update']) {
      const host = racingHost(kind);
      const client = host.client;
      const receipts = client.create_dataset('receipts/');
      await receipts.browse();
      const events = [];
      receipts.bind('updated', (pk, row) => events.push(row.version));

      const first = client.batch([
        { method: 'PATCH', url: receipts.urlFor(1), data: { memo: 'first' } },
      ], { refresh: [{ dataset: receipts, url: receipts.urlFor(1) }] });
      await host.waitForHeldGet();
      if (newer === 'batch') {
        await client.batch([
          { method: 'PATCH', url: receipts.urlFor(1), data: { memo: 'second' } },
        ], { refresh: [{ dataset: receipts, url: receipts.urlFor(1) }] });
      } else {
        await receipts.update(1, { memo: 'second' });
      }
      assert.equal(receipts.peek(1).version, 9);
      host.releaseGet();
      await assert.rejects(() => first, (err) => err instanceof RefreshError && err.saved === true);
      assert.equal(receipts.peek(1).version, 9);
      assert.equal(receipts.peek(1).memo, 'second');
      assert.deepEqual(events, [9]);
      assert.equal(host.posts, newer === 'batch' ? 2 : 1);
    }
  }
});

test('a delayed retry GET cannot publish an older version after update or the next edit', async () => {
  for (const kind of ['rest', 'memory']) {
    for (const newer of ['update', 'batch']) {
      const host = racingHost(kind, { failFirstGet: true });
      const client = host.client;
      const receipts = client.create_dataset('receipts/');
      await receipts.browse();
      const events = [];
      receipts.bind('updated', (pk, row) => events.push(row.version));

      let failure = null;
      try {
        await client.batch([
          { method: 'PATCH', url: receipts.urlFor(1), data: { memo: 'first' } },
        ], { refresh: [{ dataset: receipts, url: receipts.urlFor(1) }] });
      } catch (err) {
        failure = err;
      }
      assert.equal(failure instanceof RefreshError, true);
      host.holdGets = true;
      const retrying = failure.retry();
      await host.waitForHeldGet();
      if (newer === 'update') await receipts.update(1, { memo: 'second' });
      else {
        await client.batch([
          { method: 'PATCH', url: receipts.urlFor(1), data: { memo: 'second' } },
        ]);
      }
      const published = receipts.peek(1).version;
      host.releaseGet();
      const retried = await retrying;
      assert.equal(retried.stale, true);
      assert.equal(receipts.peek(1).version, published);
      assert.equal(receipts.peek(1).memo, 'second');
      assert.equal(events.includes(8), false);
      assert.equal(host.posts, newer === 'update' ? 1 : 2);
    }
  }
});

test('scoped list rows stay in the snapshot and do not replace canonical detail', async () => {
  const host = projectionHost();
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: host.fetchImpl });
  const receipts = client.create_dataset('receipts/');
  await receipts.browse();
  const detail = await receipts.read(2);
  assert.deepEqual(detail, { id: 2, version: 3, lines: [45, 67], title: 'other' });

  let observed = null;
  receipts.bind('updated', () => {
    observed = {
      edited: receipts.peek(1),
      other: receipts.peek(2),
      partial: receipts.snapshot('partial').rows,
      full: receipts.snapshot('full').rows,
    };
  });

  await client.batch([
    { method: 'PATCH', url: receipts.urlFor(1), data: { title: 'edited' } },
  ], {
    refresh: [
      { dataset: receipts, url: receipts.urlFor(1) },
      { dataset: receipts, url: `${receipts.urlFor()}?view=partial`, scope: 'partial' },
      { dataset: receipts, url: `${receipts.urlFor()}?view=full`, scope: 'full' },
    ],
  });

  assert.deepEqual(observed.other, { id: 2, version: 3, lines: [45, 67], title: 'other' });
  assert.deepEqual(receipts.peek(2), { id: 2, version: 3, lines: [45, 67], title: 'other' });
  assert.deepEqual(observed.partial, [{ id: 1, title: 'edited' }, { id: 2, title: 'other' }]);
  const fullOther = observed.full.find((row) => row.id === 2);
  assert.equal(fullOther.version, 3);
  assert.deepEqual(fullOther.lines, [45, 67]);
  assert.equal(observed.edited.title, 'edited');
  assert.equal(receipts.snapshot('partial').rows[0].version, undefined);
  assert.deepEqual(receipts.snapshot('partial').meta, { view: 'partial' });
});

test('reading another record does not strand a committed save or its retry', async () => {
  for (const phase of ['refresh', 'retry']) {
    const host = sharedReadHost({ failFirstDetail: phase === 'retry', autoHold: phase === 'refresh' });
    const client = host.client;
    const txns = client.create_dataset('txns/');
    assert.equal((await txns.read(1)).version, 7);
    const events = [];
    txns.bind('updated', (pk, row) => events.push([pk, row.version]));

    const detail = `${txns.urlFor(1)}register-detail/?company=2`;
    let pending;
    let failure = null;
    if (phase === 'refresh') {
      pending = client.batch([
        { method: 'PATCH', url: txns.urlFor(1), data: { memo: 'saved' } },
      ], { refresh: [{ dataset: txns, url: detail }] });
      await host.waitForHeldGet();
    } else {
      try {
        await client.batch([
          { method: 'PATCH', url: txns.urlFor(1), data: { memo: 'saved' } },
        ], { refresh: [{ dataset: txns, url: detail }] });
      } catch (err) {
        failure = err;
      }
      assert.equal(failure instanceof RefreshError, true);
      host.holdGets = true;
      pending = failure.retry();
      await host.waitForHeldGet();
    }

    const other = await txns.read(2);
    assert.equal(other.id, 2);
    assert.deepEqual(other.lines, [45, 67]);
    host.releaseGet();
    const published = await pending;
    assert.equal(published.stale, undefined);
    assert.equal(host.posts, 1);
    assert.equal(txns.peek(1).version, 8);
    assert.equal(txns.peek(1).memo, 'saved');
    assert.deepEqual(txns.peek(2), other);
    assert.deepEqual(events, [[1, 8]]);
  }
});

test('concurrent reads of other records stay intact across save, refresh, and retry', async () => {
  for (const kind of ['rest', 'memory']) {
    for (const phase of ['refresh', 'retry']) {
      const host = sharedReadHost({ kind, failFirstDetail: phase === 'retry', autoHold: phase === 'refresh' });
      const client = host.client;
      const txns = client.create_dataset('txns/');
      const notes = client.create_dataset('notes/');
      await txns.read(1);
      const events = [];
      txns.bind('updated', (pk, row) => events.push(row.version));
      const detail = `${txns.urlFor(1)}register-detail/?company=2`;

      let pending;
      if (phase === 'refresh') {
        pending = client.batch([
          { method: 'PATCH', url: txns.urlFor(1), data: { memo: 'saved' } },
        ], {
          refresh: [
            { dataset: txns, url: detail },
            { dataset: txns, url: `${txns.urlFor()}?company=2`, scope: 'company-2' },
          ],
        });
        await host.waitForHeldGet();
      } else {
        let failure = null;
        try {
          await client.batch([
            { method: 'PATCH', url: txns.urlFor(1), data: { memo: 'saved' } },
          ], { refresh: [{ dataset: txns, url: detail }] });
        } catch (err) {
          failure = err;
        }
        host.holdGets = true;
        pending = failure.retry();
        await host.waitForHeldGet();
      }

      const other = await txns.read(2);
      const note = await notes.read(9);
      host.releaseGet();
      const published = await pending;
      assert.equal(published.stale, undefined);
      assert.equal(host.posts, 1);
      assert.equal(txns.peek(1).version, 8);
      assert.deepEqual(txns.peek(2), other);
      assert.deepEqual(notes.peek(9), note);
      assert.deepEqual(events, [8]);
      if (phase === 'refresh') {
        assert.equal(txns.snapshot('company-2').meta.count, 2);
        assert.deepEqual(txns.peek(2).lines, [45, 67]);
      }
    }
  }
});

test('scoped browse keeps server membership and metadata without replacing detail', async () => {
  for (const kind of ['rest', 'memory']) {
    const host = sharedReadHost({ kind });
    const client = host.client;
    const txns = client.create_dataset('txns/');
    const detail = await txns.read(2);
    assert.equal(detail.version, 3);
    assert.deepEqual(detail.lines, [45, 67]);
    assert.equal(detail.title, 'other');

    await client.batch([
      { method: 'PATCH', url: txns.urlFor(1), data: { memo: 'saved' } },
    ], {
      refresh: [
        { dataset: txns, url: `${txns.urlFor(1)}register-detail/?company=2` },
        { dataset: txns, url: `${txns.urlFor()}?month=11`, scope: 'nov' },
      ],
    });
    assert.deepEqual(txns.peek(2), detail);
    assert.equal(txns.snapshot('nov').rows[0].id, 2);
    assert.equal(txns.snapshot('nov').meta.count, 1);
    assert.equal(txns.snapshot('nov').url, `${txns.urlFor()}?month=11`);

    const listed = await txns.browse({ scope: 'nov', month: '11' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 2);
    assert.deepEqual(txns.peek(2), detail);
    assert.equal(txns.snapshot('nov').rows[0].id, 2);
    if (kind === 'rest') {
      assert.deepEqual(listed, [{ id: 2, title: 'other' }]);
      assert.deepEqual(txns.snapshot('nov').rows, [{ id: 2, title: 'other' }]);
      assert.deepEqual(txns.snapshot('nov').meta, { count: 1, month: '11' });
    } else {
      assert.equal(txns.snapshot('nov').meta.count, 1);
    }
    assert.equal(txns.snapshot('nov').url, `${txns.urlFor()}?month=11`);

    await txns.browse({ scope: 'open', status: 'open' });
    assert.equal(txns.snapshot('open').rows.length, 2);
    assert.equal(txns.snapshot('open').meta.count, 2);
    assert.deepEqual(txns.peek(2), detail);
    assert.equal(txns.snapshot('nov').rows[0].id, 2);

    const unscoped = await txns.browse();
    assert.equal(unscoped.length, 2);
    assert.equal(txns.peek(2).title, 'other');
  }
});

test('browse, detail reads, and batch refresh keep scopes and canonical records apart', async () => {
  const host = sharedReadHost();
  const client = host.client;
  const txns = client.create_dataset('txns/');
  await txns.read(1);
  await txns.read(2);
  await txns.browse({ scope: 'nov', month: '11' });
  await txns.browse({ scope: 'open', status: 'open' });
  const openBefore = txns.snapshot('open');
  const detailBefore = txns.peek(2);

  host.autoHold = true;
  host.holdGets = true;
  const saving = client.batch([
    { method: 'PATCH', url: txns.urlFor(1), data: { memo: 'saved' } },
  ], {
    refresh: [
      { dataset: txns, url: `${txns.urlFor(1)}register-detail/?company=2` },
      { dataset: txns, url: `${txns.urlFor()}?month=11`, scope: 'nov' },
    ],
  });
  await host.waitForHeldGet();
  await txns.read(2);
  await txns.browse({ scope: 'open', status: 'open' });
  host.releaseGet();
  await saving;

  assert.equal(txns.peek(1).version, 8);
  assert.deepEqual(txns.peek(2), detailBefore);
  assert.deepEqual(txns.snapshot('open').rows, openBefore.rows);
  assert.equal(txns.snapshot('nov').url, `${txns.urlFor()}?month=11`);
  assert.equal(txns.snapshot('nov').meta.count, 1);
  assert.equal(host.posts, 1);

  const fresh = await txns.read(1);
  assert.equal(fresh.version, 8);
  await txns.update(2, { title: 'renamed' });
  assert.equal(txns.peek(2).title, 'renamed');
  assert.deepEqual(txns.peek(2).lines, [45, 67]);
  assert.equal(txns.snapshot('nov').rows[0].title, 'other');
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

function queryClient(kind, { failFirstDetail = false } = {}) {
  const rows = new Map([
    ['1', { id: 1, version: 7, lines: [45], title: 'txn', company: 2, status: 'open' }],
    ['2', { id: 2, version: 3, lines: [45, 67], title: 'other', company: 2, status: 'open', kind: 'note' }],
  ]);
  const client = kind === 'memory'
    ? new MemoryClient({ seed: { 'txns/': [...rows.values()] } })
    : new RESTfulClient({
      baseURL: '/api/',
      fetchImpl: async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        const parsed = new URL(String(url), 'http://dataset.test');
        const path = parsed.pathname;
        if (method === 'POST' && path.endsWith('/batch/')) {
          const op = JSON.parse(init.body)[0];
          const current = rows.get('1');
          rows.set('1', { ...current, ...op.data, id: 1 });
          return json(200, { results: [{ index: 0, method: op.method, url: op.url, status: 200, data: { ...rows.get('1'), version: 8, lines: [45] } }] });
        }
        if (method === 'GET') {
          client.seenDetail = String(url);
          if (path.includes('/txns/1')) client.detailGets.push(String(url));
          if (failFirstDetail && client.detailGets.length === 1 && path.includes('/register-detail/')) {
            return json(500, { form: ['detail failed'] });
          }
          if (path.includes('/register-detail/') || /\/txns\/\d+\/$/.test(path)) {
            const pk = path.includes('/register-detail/') ? '1' : path.split('/').filter(Boolean).pop();
            return json(200, rows.get(String(pk)));
          }
          if (![...parsed.searchParams.keys()].length) {
            return json(200, [...rows.values()]);
          }
          const list = [...rows.values()].filter((row) => {
            for (const [key, value] of parsed.searchParams.entries()) {
              if (String(row[key]) !== value) return false;
            }
            return true;
          }).map((row) => ({ id: row.id, title: row.title, company: row.company, status: row.status, ...(row.kind ? { kind: row.kind } : {}) }));
          const meta = { count: list.length, ordering: 'id' };
          if (parsed.searchParams.get('company')) meta.company = parsed.searchParams.get('company');
          if (parsed.searchParams.get('status')) meta.status = parsed.searchParams.get('status');
          return json(200, { ...meta, results: list });
        }
        return json(404, { form: ['missing'] });
      },
    });
  client.seenDetail = null;
  client.detailGets = [];
  if (kind === 'memory') {
    const original = client._readRefresh.bind(client);
    client._readRefresh = async (entry) => {
      client.seenDetail = entry.url;
      if (String(entry.url).includes('/txns/1') || String(entry.url).includes('txns/1')) {
        client.detailGets.push(entry.url);
      }
      return original(entry);
    };
  }
  return client;
}

function racingHost(kind, { failFirstGet = false } = {}) {
  const receipt = { id: 1, version: 7, memo: 'morning' };
  let hold = null;
  const held = deferred();
  const host = {
    posts: 0,
    holdGets: false,
    failFirstGet,
    gets: 0,
  };
  host.waitForHeldGet = () => held.promise;
  host.releaseGet = () => hold.release();

  async function maybeHold(captured) {
    host.gets += 1;
    if (host.failFirstGet && host.gets === 1) {
      const err = new Error('read failed');
      err.status = 500;
      throw err;
    }
    if (host.holdGets || (!host.failFirstGet && host.gets === 1 && host.posts === 1)) {
      hold = deferred();
      held.release();
      await hold.promise;
    }
    return captured;
  }

  if (kind === 'memory') {
    const client = new MemoryClient({ seed: { 'receipts/': [receipt] } });
    const originalBatch = client.batch.bind(client);
    client.batch = async (operations, options) => {
      host.posts += 1;
      return originalBatch(operations, options);
    };
    const originalUpdate = client._update.bind(client);
    client._update = async (dataset, pk, data) => {
      const row = await originalUpdate(dataset, pk, data);
      receipt.memo = row.memo;
      receipt.version = (receipt.version || 7) + 1;
      row.version = receipt.version;
      client._ensureStore('receipts/').set('1', { ...row, version: receipt.version });
      return { ...row, version: receipt.version };
    };
    const originalRefresh = client._readRefresh.bind(client);
    client._readRefresh = async (entry) => {
      const item = await originalRefresh(entry);
      if (item.kind === 'record') {
        const captured = { ...item.record, version: receipt.version, memo: item.record.memo };
        try {
          await maybeHold(captured);
        } catch (err) {
          throw err;
        }
        return { ...item, record: captured };
      }
      return item;
    };
    host.client = client;
    return host;
  }

  host.client = new RESTfulClient({
    baseURL: '/api/',
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      const path = new URL(String(url), 'http://dataset.test').pathname;
      if (method === 'POST' && path.endsWith('/batch/')) {
        host.posts += 1;
        const op = JSON.parse(init.body)[0];
        receipt.memo = op.data.memo;
        receipt.version += 1;
        return json(200, { results: [{ index: 0, method: op.method, url: op.url, status: 200, data: { ...receipt } }] });
      }
      if (method === 'PATCH' && path.endsWith('/receipts/1/')) {
        const body = JSON.parse(init.body);
        receipt.memo = body.memo;
        receipt.version += 1;
        return json(200, receipt);
      }
      if (method === 'GET' && path.endsWith('/receipts/1/')) {
        const captured = { ...receipt };
        try {
          await maybeHold(captured);
        } catch {
          return json(500, { form: ['read failed'] });
        }
        return json(200, captured);
      }
      if (method === 'GET' && path.endsWith('/receipts/')) return json(200, [receipt]);
      return json(404, { form: ['missing'] });
    },
  });
  return host;
}

function projectionHost() {
  const rows = new Map([
    ['1', { id: 1, version: 4, lines: [20], title: 'edited-before' }],
    ['2', { id: 2, version: 3, lines: [45, 67], title: 'other' }],
  ]);
  return {
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      const parsed = new URL(String(url), 'http://dataset.test');
      if (method === 'POST' && parsed.pathname.endsWith('/batch/')) {
        const op = JSON.parse(init.body)[0];
        const current = rows.get('1');
        rows.set('1', { ...current, title: op.data.title, version: current.version + 1 });
        return json(200, { results: [{ index: 0, method: op.method, url: op.url, status: 200, data: rows.get('1') }] });
      }
      if (method === 'GET' && parsed.pathname.endsWith('/receipts/1/')) return json(200, rows.get('1'));
      if (method === 'GET' && parsed.pathname.endsWith('/receipts/2/')) return json(200, rows.get('2'));
      if (method === 'GET' && parsed.pathname.endsWith('/receipts/')) {
        const view = parsed.searchParams.get('view');
        const list = [...rows.values()];
        if (view === 'partial') return json(200, { view, results: list.map((row) => ({ id: row.id, title: row.title })) });
        return json(200, list);
      }
      return json(404, { form: ['missing'] });
    },
  };
}

function deferred() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function sharedReadHost({ kind = 'rest', failFirstDetail = false, autoHold = false } = {}) {
  const txns = new Map([
    ['1', { id: 1, version: 7, memo: 'morning', title: 'txn', company: 2, status: 'open', month: '10', lines: [11] }],
    ['2', { id: 2, version: 3, lines: [45, 67], title: 'other', company: 2, status: 'open', month: '11' }],
  ]);
  const notes = new Map([
    ['9', { id: 9, body: 'keep' }],
  ]);
  let hold = null;
  const held = deferred();
  const host = {
    posts: 0,
    holdGets: false,
    autoHold,
    failFirstDetail,
    detailGets: 0,
  };
  host.waitForHeldGet = () => held.promise;
  host.releaseGet = () => hold.release();

  async function maybeHold(captured) {
    host.detailGets += 1;
    if (host.failFirstDetail && host.detailGets === 1) {
      const err = new Error('detail failed');
      err.status = 500;
      throw err;
    }
    if (host.holdGets || (host.autoHold && !host.failFirstDetail && host.detailGets === 1 && host.posts === 1)) {
      hold = deferred();
      held.release();
      await hold.promise;
    }
    return captured;
  }

  if (kind === 'memory') {
    const client = new MemoryClient({
      seed: {
        'txns/': [...txns.values()],
        'notes/': [...notes.values()],
      },
    });
    const originalBatch = client.batch.bind(client);
    client.batch = async (operations, options) => {
      host.posts += 1;
      return originalBatch(operations, options);
    };
    const originalUpdate = client._update.bind(client);
    client._update = async (dataset, pk, data) => {
      const row = await originalUpdate(dataset, pk, data);
      if (dataset.resource === 'txns/' && String(pk) === '1') {
        const next = { ...row, version: 8 };
        client._ensureStore('txns/').set('1', next);
        return next;
      }
      return row;
    };
    const originalRefresh = client._readRefresh.bind(client);
    client._readRefresh = async (entry) => {
      const item = await originalRefresh(entry);
      if (item.kind === 'record' && String(item.record.id) === '1') {
        const captured = { ...item.record };
        try {
          await maybeHold(captured);
        } catch (err) {
          throw err;
        }
        return { ...item, record: captured };
      }
      return item;
    };
    host.client = client;
    return host;
  }

  host.client = new RESTfulClient({
    baseURL: '/api/',
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      const parsed = new URL(String(url), 'http://dataset.test');
      const path = parsed.pathname;
      if (method === 'POST' && path.endsWith('/batch/')) {
        host.posts += 1;
        const op = JSON.parse(init.body)[0];
        const current = txns.get('1');
        txns.set('1', { ...current, memo: op.data.memo ?? current.memo, version: 8 });
        return json(200, { results: [{ index: 0, method: op.method, url: op.url, status: 200, data: txns.get('1') }] });
      }
      if (method === 'PATCH' && path.endsWith('/txns/2/')) {
        const body = JSON.parse(init.body);
        const current = txns.get('2');
        txns.set('2', { ...current, ...body, id: 2 });
        return json(200, txns.get('2'));
      }
      if (method === 'GET' && path.endsWith('/notes/9/')) return json(200, notes.get('9'));
      if (method === 'GET' && (path.endsWith('/txns/2/') || path.endsWith('/txns/1/'))) {
        const pk = path.endsWith('/txns/2/') ? '2' : '1';
        return json(200, txns.get(pk));
      }
      if (method === 'GET' && path.includes('/register-detail/')) {
        const captured = { ...txns.get('1') };
        try {
          await maybeHold(captured);
        } catch {
          return json(500, { form: ['detail failed'] });
        }
        return json(200, captured);
      }
      if (method === 'GET' && path.endsWith('/txns/')) {
        if (parsed.searchParams.get('month') === '11') {
          return json(200, { count: 1, month: '11', results: [{ id: 2, title: 'other' }] });
        }
        if (parsed.searchParams.get('company') === '2' || parsed.searchParams.get('status') === 'open') {
          const rows = [...txns.values()].map((row) => ({ id: row.id, title: row.title, company: row.company, status: row.status }));
          return json(200, { count: rows.length, results: rows });
        }
        return json(200, [...txns.values()]);
      }
      return json(404, { form: ['missing'] });
    },
  });
  return host;
}
