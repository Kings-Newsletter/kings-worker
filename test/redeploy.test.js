import test from 'node:test';
import assert from 'node:assert/strict';

import { createSportsRedeployer, dataFingerprint } from '../src/sports/redeploy.js';
import { createFakeDb } from './helpers/fake-mongo.js';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
const NOW = Date.parse('2026-12-02T12:00:00Z');

async function seed(db, score = { home: 1, away: 0 }) {
  const shared = db.collection('sports');
  await shared.updateOne(
    { _id: 'espn:1' },
    { $set: { type: 'fixture', status: 'finished', score, kickoff: new Date(NOW - 86_400_000) } },
    { upsert: true }
  );
  await shared.updateOne(
    { _id: 'table:brasileirao-serie-a:geral' },
    { $set: { type: 'standings', rows: [{ position: 1, team: 'Flamengo', points: 81, played: 37 }] } },
    { upsert: true }
  );
}

function hookRecorder(ok = true) {
  const calls = [];
  return { calls, fetchFn: async (url, init) => (calls.push({ url, method: init?.method }), { ok, status: ok ? 200 : 500 }) };
}

test('sem URL do hook, não faz nada', async () => {
  const db = createFakeDb();
  const result = await createSportsRedeployer({ hookUrl: '', logger: quietLogger }).check(db);
  assert.equal(result.reason, 'disabled');
});

test('pede build na primeira vez e não repete com os mesmos dados', async () => {
  const db = createFakeDb();
  await seed(db);
  const hook = hookRecorder();
  const redeployer = createSportsRedeployer({ hookUrl: 'https://hook', logger: quietLogger, fetchFn: hook.fetchFn, now: () => NOW });
  assert.equal((await redeployer.check(db)).triggered, true);
  assert.equal((await redeployer.check(db)).reason, 'unchanged');
  assert.deepEqual(hook.calls, [{ url: 'https://hook', method: 'POST' }]);
});

test('dado novo dentro do intervalo mínimo espera; depois dele, pede build', async () => {
  const db = createFakeDb();
  await seed(db);
  const hook = hookRecorder();
  let clock = NOW;
  const redeployer = createSportsRedeployer({
    hookUrl: 'https://hook',
    minIntervalMs: 3 * 60 * 60 * 1000,
    logger: quietLogger,
    fetchFn: hook.fetchFn,
    now: () => clock
  });
  await redeployer.check(db);
  await seed(db, { home: 2, away: 0 });
  clock += 60 * 60 * 1000;
  assert.equal((await redeployer.check(db)).reason, 'too-soon');
  clock += 3 * 60 * 60 * 1000;
  assert.equal((await redeployer.check(db)).triggered, true);
  assert.equal(hook.calls.length, 2);
});

test('hook com erro não grava a impressão digital (tenta de novo depois)', async () => {
  const db = createFakeDb();
  await seed(db);
  const failing = hookRecorder(false);
  const redeployer = createSportsRedeployer({ hookUrl: 'https://hook', logger: quietLogger, fetchFn: failing.fetchFn, now: () => NOW });
  assert.equal((await redeployer.check(db)).reason, 'hook-failed');
  assert.equal((await redeployer.check(db)).reason, 'hook-failed');
});

test('a impressão digital muda com o placar', async () => {
  const db = createFakeDb();
  await seed(db);
  const before = await dataFingerprint(db, NOW);
  await seed(db, { home: 1, away: 1 });
  assert.notEqual(await dataFingerprint(db, NOW), before);
});
