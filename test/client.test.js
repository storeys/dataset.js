import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MemoryClient, RESTfulClient } from '../src/index.js';
import { createExampleTransport } from '../example/transport.js';

const RECEIPTS = [
  { id: 1, payee: 'Blue Bottle', title: 'Coffee' },
  { id: 2, payee: 'Office Depot', title: 'Paper' },
];
const LINES = [
  { id: 11, receipt: 1, account: 45, amount: '4.00' },
  { id: 12, receipt: 1, account: 67, amount: '0.50' },
];

test('callers sharing a client and resource share confirmed data and events', async () => {
  const client = memoryClient();
  const a = client.create_dataset('receipts/');
  const b = client.create_dataset('receipts/');
  assert.equal(a, b);
  await a.browse();
  const seen = [];
  b.bind('updated', (pk, row) => seen.push([pk, row.payee]));
  await a.update(1, { payee: 'Juniper' });
  assert.equal(b.peek(1).payee, 'Juniper');
  assert.deepEqual(seen, [[1, 'Juniper']]);
});

test('different client identities stay isolated', async () => {
  const left = memoryClient();
  const right = memoryClient();
  await left.create_dataset('receipts/').browse();
  await right.create_dataset('receipts/').browse();
  await left.create_dataset('receipts/').update(1, { payee: 'Left' });
  assert.equal(right.create_dataset('receipts/').peek(1).payee, 'Blue Bottle');
});

test('memory and REST share browse, read, create, update, and remove', async () => {
  for (const client of [memoryClient(), restClient()]) {
    const receipts = client.create_dataset('receipts/');
    const listed = await receipts.browse();
    assert.equal(listed.length, 2);
    const one = await receipts.read(1);
    assert.equal(one.payee, 'Blue Bottle');
    const created = await receipts.create({ payee: 'New Shop', title: 'Snack' });
    assert.ok(created.id);
    assert.equal((await receipts.read(created.id)).payee, 'New Shop');
    const updated = await receipts.update(created.id, { payee: 'Newer Shop' });
    assert.equal(updated.payee, 'Newer Shop');
    await receipts.remove(created.id);
    assert.equal(receipts.peek(created.id), null);
  }
});

test('unbind and the function returned by bind both release a subscription', async () => {
  const receipts = memoryClient().create_dataset('receipts/');
  await receipts.browse();
  const seen = [];
  const first = (pk) => seen.push(`a${pk}`);
  const stop = receipts.bind('updated', first);
  const second = (pk) => seen.push(`b${pk}`);
  receipts.bind('updated', second);
  await receipts.update(1, { payee: 'One' });
  stop();
  receipts.unbind('updated', second);
  await receipts.update(1, { payee: 'Two' });
  assert.deepEqual(seen, ['a1', 'b1']);
});

test('a successful batch writes every cache before the first observer runs', async () => {
  for (const client of [memoryClient(), restClient()]) {
    const receipts = client.create_dataset('receipts/');
    const lines = client.create_dataset('lines/');
    await receipts.browse();
    await lines.browse();
    let observed = null;
    receipts.bind('updated', () => {
      observed = {
        payee: receipts.peek(1).payee,
        account: lines.peek(12).account,
      };
    });
    const result = await client.batch([
      { method: 'PATCH', url: receipts.urlFor(1), data: { payee: '  Juniper   Foods ' } },
      { method: 'PATCH', url: lines.urlFor(12), data: { account: 89 } },
    ]);
    assert.equal(result.results.length, 2);
    assert.equal(observed.account, 89);
    assert.match(observed.payee, /Juniper/);
    assert.equal(receipts.peek(1).payee.includes('Juniper'), true);
    assert.equal(lines.peek(12).account, 89);
    assert.equal(lines.peek(11).account, 45);
  }
});

test('REST batch returns the normalized payee from the transport', async () => {
  const client = restClient();
  const receipts = client.create_dataset('receipts/');
  await receipts.browse();
  await client.batch([
    { method: 'PATCH', url: receipts.urlFor(1), data: { payee: '  Juniper   Foods ' } },
  ]);
  assert.equal(receipts.peek(1).payee, 'Juniper Foods');
});

test('a rejected batch leaves both caches unchanged and emits error, not updated', async () => {
  const transport = createExampleTransport({
    receipts: RECEIPTS,
    lines: LINES,
    reject: (op) => (String(op.url).includes('/lines/12') ? { account: ['Unknown account'] } : null),
  });
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: transport });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse();
  await lines.browse();
  const events = [];
  receipts.bind('updated', () => events.push('receipt'));
  lines.bind('updated', () => events.push('line'));
  const errors = [];
  lines.bind('error', (error) => errors.push(error));
  await assert.rejects(() => client.batch([
    { method: 'PATCH', url: receipts.urlFor(1), data: { payee: 'Juniper Foods' } },
    { method: 'PATCH', url: lines.urlFor(12), data: { account: 0 } },
  ]));
  assert.equal(receipts.peek(1).payee, 'Blue Bottle');
  assert.equal(lines.peek(12).account, 67);
  assert.deepEqual(events, []);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, 'BatchError');
});

test('retry after a rejected batch succeeds once', async () => {
  let fail = true;
  const transport = createExampleTransport({
    receipts: RECEIPTS,
    lines: LINES,
    reject: (op) => (fail && String(op.url).includes('/lines/12') ? { account: ['Unknown account'] } : null),
  });
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: transport });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse();
  await lines.browse();
  const ops = [
    { method: 'PATCH', url: receipts.urlFor(1), data: { payee: 'Juniper Foods' } },
    { method: 'PATCH', url: lines.urlFor(12), data: { account: 89 } },
  ];
  await assert.rejects(() => client.batch(ops));
  fail = false;
  transport.setReject(null);
  const result = await client.batch(ops);
  assert.equal(result.results.length, 2);
  assert.equal(receipts.peek(1).payee, 'Juniper Foods');
  assert.equal(lines.peek(12).account, 89);
  const writes = transport.log.filter((entry) => entry.method === 'POST' && entry.path.endsWith('/batch/'));
  assert.equal(writes.length, 2);
});

test('create in a batch receives a PK and fires added after the cache is written', async () => {
  for (const client of [memoryClient(), restClient()]) {
    const lines = client.create_dataset('lines/');
    await lines.browse();
    let seen = null;
    lines.bind('added', (pk, row) => {
      seen = { pk, cached: lines.peek(pk), account: row.account };
    });
    const result = await client.batch([
      { method: 'POST', url: lines.urlFor(), data: { receipt: 1, account: 12, amount: '1.00' } },
    ]);
    const pk = result.results[0].data.id;
    assert.ok(pk);
    assert.equal(lines.peek(pk).account, 12);
    assert.equal(seen.pk, pk);
    assert.equal(seen.cached.account, 12);
  }
});

test('a memory dataset holds an independent draft', async () => {
  const confirmed = restClient();
  const draft = new MemoryClient();
  const receipts = confirmed.create_dataset('receipts/');
  const editors = draft.create_dataset('editors/');
  await receipts.browse();
  const editor = await editors.create({ receipt: 1, payee: 'Draft Payee' });
  assert.equal(receipts.peek(1).payee, 'Blue Bottle');
  await editors.update(editor.id, { payee: 'Still Draft' });
  assert.equal((await editors.read(editor.id)).payee, 'Still Draft');
  assert.equal(receipts.peek(1).payee, 'Blue Bottle');
});

test('batch does not issue independent writes', async () => {
  const transport = createExampleTransport({ receipts: RECEIPTS, lines: LINES });
  const client = new RESTfulClient({ baseURL: '/api/', fetchImpl: transport });
  const receipts = client.create_dataset('receipts/');
  const lines = client.create_dataset('lines/');
  await receipts.browse();
  await lines.browse();
  transport.log.length = 0;
  await client.batch([
    { method: 'PATCH', url: receipts.urlFor(1), data: { payee: 'Juniper Foods' } },
    { method: 'PATCH', url: lines.urlFor(12), data: { account: 89 } },
  ]);
  assert.deepEqual(transport.log.map((entry) => `${entry.method} ${entry.path}`), ['POST /api/batch/']);
});

function memoryClient() {
  return new MemoryClient({
    seed: {
      'receipts/': RECEIPTS,
      'lines/': LINES,
    },
  });
}

function restClient() {
  return new RESTfulClient({
    baseURL: '/api/',
    fetchImpl: createExampleTransport({ receipts: RECEIPTS, lines: LINES }),
  });
}
