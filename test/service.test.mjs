import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeviceService, runCase } from '../src/model.mjs';
import { ValidationError } from '../src/errors.mjs';

test('新的软管、台架与试验申请可在运行中加入', () => {
  const service = new DeviceService({
    hoses: { H: { label: 'blue' } },
    topology: { before: { a: 'H' } },
  });
  service.startSession('r');
  service.addHose({ id: 'K', label: 'blue' });
  service.addBench({ id: 'B2', name: '第二试验台' });
  service.requestTest({ id: 'leak', ends: ['a'], duration: 1, bench: 'B2' });
  const claim = service.claim('leak', 'r');
  assert.equal(claim.status, 'rejected'); // 还没有读数
  service.readPressure({ end: 'a', session: 'r', mount: 1, span: [0, 2], steady: true });
  assert.equal(service.claimReport(claim.id).status, 'approved');
});

test('软管序号一经使用不可复用，接头标签可以复用', () => {
  const service = new DeviceService({ hoses: { H: { label: 'blue' } } });
  service.addHose({ id: 'J', label: 'blue' });
  assert.throws(() => service.addHose({ id: 'H', label: 'green' }), /序号不复用/);
});

test('安装代次不能倒退或复用', () => {
  const service = new DeviceService({
    hoses: { H: { label: 'blue' }, J: { label: 'blue' } },
    topology: { before: { a: 'H' } },
  });
  service.startSession('r');
  service.detach('a');
  assert.throws(() => service.move('a', 'J', 1), /必须大于/);
  service.move('a', 'J', 2);
  service.detach('a');
  assert.throws(() => service.move('a', 'H', 2), /必须大于/);
  assert.equal(service.currentTopology().a, undefined);
});

test('未知事件与非法输入给出带域信息的错误', () => {
  const service = new DeviceService({ hoses: { H: { label: 'blue' } }, topology: { before: { a: 'H' } } });
  assert.throws(() => service.apply(['nope']), error => error instanceof ValidationError && error.code === 'UNKNOWN_EVENT');
  assert.throws(() => service.move('a', 'H', 1), /必须大于/);
  assert.throws(() => service.readPressure({ end: 'a', session: 'ghost', mount: 1, span: [0, 1] }), /不存在/);
});

test('读数必须引用已存在的安装代次', () => {
  const service = new DeviceService({
    hoses: { H: { label: 'blue' } },
    requests: { short: { ends: ['a'], duration: 1 } },
    topology: { before: { a: 'H' } },
  });
  service.startSession('r');
  service.readPressure({ end: 'a', session: 'r', mount: 4, span: [0, 3], steady: true });
  const claim = service.claim('short', 'r');
  assert.equal(claim.status, 'rejected');
  assert.ok(claim.problems.some(item => item.code === 'UNCONFIRMED_MOUNT'));
});

test('事件数组可驱动完整流程并保留历史', () => {
  const { service, report } = runCase({
    hoses: { H: { label: 'blue' } },
    benches: { A: {}, B: {} },
    requests: { short: { ends: ['a'], duration: 2 } },
    topology: { before: { a: 'H' } },
    messages: [{ end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true }],
    events: [
      ['test', 'r'],
      ['claim', 'short', 'r'],
      ['authorize', 'claim-1', 'B'],
      ['detach', 'a'],
      ['rehang', 'a', { readSerial: 'H' }],
      ['query', 'r'],
    ],
  });
  assert.equal(service.currentTopology().a, 'H');
  const claim = report.claims[0];
  assert.equal(claim.status, 'approved');
  assert.equal(claim.authorizations[0].status, 'granted');
  const actions = report.history.map(item => item.action);
  for (const action of ['test', 'claim', 'authorize', 'detach', 'rehang', 'query']) {
    assert.ok(actions.includes(action), action);
  }
});

test('报告是快照，外部修改不会影响服务状态', () => {
  const service = new DeviceService({ hoses: { H: { label: 'blue' } }, topology: { before: { a: 'H' } } });
  service.startSession('r');
  const report = service.report();
  report.sessions.r.ends.a = 'J';
  assert.equal(service.report().sessions.r.ends.a, 'H');
});
