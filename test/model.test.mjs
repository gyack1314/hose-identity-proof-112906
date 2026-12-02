import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeviceService, runCase } from '../src/model.mjs';

const BLUE = { H: { label: 'blue' }, J: { label: 'blue' } };

function build(extra = {}) {
  const source = {
    hoses: structuredClone(BLUE),
    benches: { A: {}, B: {} },
    requests: {
      transfer: { ends: ['a', 'b'], duration: 4 },
      short: { ends: ['a'], duration: 2 },
    },
    topology: { before: { a: 'H', b: 'H' } },
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true },
    ],
    ...extra,
  };
  return new DeviceService(source);
}

function statusOf(service, claimId) {
  return service.claimReport(claimId).status;
}

test('同一安装代次、同一设备时段、覆盖完整时判为有据', () => {
  const service = build();
  service.startSession('r');
  const claim = service.claim('transfer', 'r');
  assert.equal(claim.status, 'approved');
  assert.equal(claim.coverage, 4);
  assert.deepEqual(claim.acceptedEnds, ['a', 'b']);
  assert.deepEqual(claim.problems, []);
});

test('两端序号不同时，即使标签相同也拒绝完整试验', () => {
  const service = build();
  service.startSession('r');
  service.move('b', 'J', 2);
  const claim = service.claim('transfer', 'r');
  assert.equal(claim.status, 'partial');
  assert.deepEqual(claim.acceptedEnds, ['a']);
  const codes = claim.problems.map(item => item.code);
  assert.ok(codes.includes('STALE_MOUNT'), codes.join(','));
});

test('同一 session 内两端真正同一条软管才可通过', () => {
  const service = build({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true },
    ],
  });
  service.startSession('r');
  assert.equal(statusOf(service, service.claim('transfer', 'r').id), 'approved');
});

test('一个端位能完成的短测试保留，需要两侧的用途必须等待', () => {
  const service = build();
  service.startSession('r');
  service.detach('b');
  const short = service.claim('short', 'r');
  assert.equal(short.status, 'approved');
  assert.deepEqual(short.acceptedEnds, ['a']);
  const transfer = service.claim('transfer', 'r');
  assert.equal(transfer.status, 'partial');
  assert.deepEqual(transfer.acceptedEnds, ['a']);
  assert.ok(transfer.problems.some(item => item.code === 'ATTACHMENT_UNCONFIRMED'));
});

test('部分端位的签署保留，但不能授权下一工位', () => {
  const service = build();
  service.startSession('r');
  service.detach('b');
  const claim = service.claim('transfer', 'r');
  assert.equal(claim.status, 'partial');
  assert.deepEqual(claim.acceptedEnds, ['a']);
  assert.throws(() => service.authorize(claim.id, 'A'), /部分端位/);
});

test('拆下再挂回原位且实际读到同一序号时保留原证明', () => {
  const service = build();
  service.startSession('r');
  const id = service.claim('transfer', 'r').id;
  service.detach('b');
  assert.equal(statusOf(service, id), 'suspended');
  const outcome = service.rehang('b', { readSerial: 'H' });
  assert.equal(outcome.verdict, 'same-hose');
  assert.equal(outcome.mount, 1);
  assert.equal(outcome.proof, 'preserved');
  assert.equal(statusOf(service, id), 'approved');
});

test('挂回原位但读到另一序号时按换件处理，旧证明作废', () => {
  const service = build();
  service.startSession('r');
  const id = service.claim('transfer', 'r').id;
  service.detach('b');
  const outcome = service.rehang('b', { readSerial: 'J' });
  assert.equal(outcome.verdict, 'replaced');
  assert.equal(outcome.mount, 2);
  assert.equal(outcome.previousSerial, 'H');
  const claim = service.claimReport(id);
  assert.notEqual(claim.status, 'approved');
  assert.ok(claim.problems.some(item => item.code === 'STALE_MOUNT'));
  assert.ok(!claim.acceptedEnds.includes('b'));
});

test('挂回原位没有读标时不得声称同一软管', () => {
  const service = build();
  service.startSession('r');
  const id = service.claim('transfer', 'r').id;
  service.detach('b');
  const outcome = service.rehang('b', {});
  assert.equal(outcome.verdict, 'unconfirmed');
  assert.equal(outcome.sameHose, false);
  assert.equal(outcome.proof, 'not-preserved');
  assert.equal(statusOf(service, id), 'suspended');
  const alternatives = service.alternatives('r');
  assert.equal(alternatives.find(item => item.request === 'short').feasible, true);
});

test('仅凭同标签读标无法区分软管，挂回判为存疑', () => {
  const service = build();
  service.startSession('r');
  const id = service.claim('transfer', 'r').id;
  service.detach('b');
  const outcome = service.rehang('b', { readLabel: 'blue' });
  assert.equal(outcome.verdict, 'label-ambiguous');
  assert.deepEqual(outcome.candidates, ['H', 'J']);
  assert.equal(outcome.sameHose, false);
  assert.notEqual(statusOf(service, id), 'approved');
});

test('已授权下一工位后出现连接冲突：保留过去动作并从工单给出限制与替代试验', () => {
  const service = build();
  service.startSession('r');
  const id = service.claim('transfer', 'r').id;
  const authorization = service.authorize(id, 'B');
  assert.equal(authorization.status, 'granted');

  service.detach('b');
  service.rehang('b', { readSerial: 'J' });

  const claim = service.claimReport(id);
  assert.equal(claim.status, 'conflicted');
  const [auth] = claim.authorizations;
  assert.equal(auth.status, 'restricted');
  assert.equal(auth.reason, 'conflicted');
  assert.equal(auth.history[0].from, 'granted');

  const order = service.query(id);
  assert.equal(order.kind, 'claim');
  assert.ok(order.restrictions.length > 0);
  const short = order.alternatives.find(item => item.request === 'short');
  assert.equal(short.feasible, true);
  const transfer = order.alternatives.find(item => item.request === 'transfer');
  assert.equal(transfer.feasible, false);
  assert.ok(transfer.reasons.length > 0);
  // Past actions are kept.
  assert.ok(service.report().history.some(entry => entry.action === 'authorize'));
  assert.throws(() => service.authorize(id, 'A'), /conflicted/);
});

test('不同 session 的读数不能拼接成同一次保持', () => {
  const service = build();
  service.startSession('r');
  service.detach('b');
  service.rehang('b', { readSerial: 'H' });
  service.startSession('s');
  const claim = service.claim('transfer', 's');
  const codes = claim.problems.map(item => item.code);
  assert.ok(codes.includes('SESSION_MISMATCH'), codes.join(','));
  assert.notEqual(claim.status, 'approved');
  // s 本身没有任何读数，不能借用 r 的保持；r 里同一条软管的单端短测试仍可保留。
  assert.equal(service.alternatives('s').find(item => item.request === 'short').feasible, false);
  service.startSession('t');
  service.readPressure({ end: 'a', session: 't', mount: 1, span: [2, 5], steady: true });
  assert.equal(service.claim('short', 't').status, 'approved');
});

test('相同安装代次但分属两个 session，单端短测试仍可保留', () => {
  const service = build();
  service.startSession('r');
  service.startSession('s');
  service.readPressure({ end: 'a', session: 's', mount: 1, span: [2, 5], steady: true });
  const short = service.claim('short', 's');
  assert.equal(short.status, 'approved');
  const transfer = service.claim('transfer', 's');
  assert.equal(transfer.status, 'partial');
});
