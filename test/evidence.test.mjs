import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeviceService } from '../src/model.mjs';

function fresh({ messages = [], requests = {}, packs = [], devices, start = true } = {}) {
  const service = new DeviceService({
    hoses: { H: { label: 'blue' }, J: { label: 'blue' } },
    benches: { A: {}, B: {} },
    requests: {
      transfer: { ends: ['a', 'b'], duration: 4 },
      short: { ends: ['a'], duration: 2 },
      ...requests,
    },
    topology: { before: { a: 'H', b: 'H' } },
    messages,
  });
  if (start) service.startSession('r', { ...(devices ?? {}), packs });
  return service;
}

test('同一次保持混用不同代次补包时判为不可用', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true, pack: 'p1' },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true, pack: 'p2' },
    ],
    packs: [{ id: 'p1', generation: 1 }, { id: 'p2', generation: 2 }],
  });
  const claim = service.claim('transfer', 'r');
  assert.notEqual(claim.status, 'approved');
  assert.ok(claim.problems.some(item => item.code === 'PACK_MIX'));
});

test('同一代次补包可以合并成同一次保持', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true, pack: 'p1' },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true, pack: 'p2' },
    ],
    packs: [{ id: 'p1', generation: 3 }, { id: 'p2', generation: 3 }],
  });
  assert.equal(service.claim('transfer', 'r').status, 'approved');
});

test('引用未装入补包的读数不能使用', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true, pack: 'ghost' },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true },
    ],
  });
  const claim = service.claim('transfer', 'r');
  assert.equal(claim.status, 'partial');
  assert.ok(claim.problems.some(item => item.code === 'PACK_UNKNOWN'));
});

test('读数来自别的设备时不算本时段证据', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true, device: 'dev-2' },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true, device: 'dev-1' },
    ],
    devices: { device: 'dev-1' },
    start: false,
  });
  service.startSession('r', { device: 'dev-1' });
  const claim = service.claim('transfer', 'r');
  assert.equal(claim.status, 'partial');
  assert.ok(claim.problems.some(item => item.code === 'DEVICE_MISMATCH'));
});

test('读数落在设备时段窗口之外时不能计入', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true },
      { end: 'b', session: 'r', mount: 1, span: [4, 9], steady: true },
    ],
    devices: { window: [0, 5] },
    start: false,
  });
  service.startSession('r', { window: [0, 5] });
  const claim = service.claim('transfer', 'r');
  const codes = claim.problems.map(item => item.code);
  assert.ok(codes.includes('SESSION_WINDOW'), codes.join(','));
  assert.notEqual(claim.status, 'approved');
  // 端位 a 独占的短测试仍留下
  assert.equal(service.claim('short', 'r').status, 'approved');
});

test('传感器归属不符的读数不能算作该端位证据', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true, sensor: 'sensor-b' },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true, sensor: 'sensor-b' },
    ],
    start: false,
  });
  service.startSession('r');
  service.setSensor('a', 'sensor-a');
  const claim = service.claim('transfer', 'r');
  assert.equal(claim.status, 'partial');
  assert.ok(claim.problems.some(item => item.code === 'SENSOR_MISMATCH'));
});

test('接管反馈的读标与登记序号不符时判为实际换件', () => {
  const service = fresh({ start: false });
  service.startSession('r');
  service.detach('b');
  const outcome = service.rehang('b', { readSerial: 'J' });
  assert.equal(outcome.verdict, 'replaced');
  assert.equal(service.currentTopology().b, 'J');
});

test('接头标签被重复使用时，实际读标仍按序号区分', () => {
  const service = fresh({
    start: false,
    messages: [{ end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true }],
  });
  service.startSession('r');
  const read = service.readLabel('a', 'blue');
  assert.equal(read.status, 'ambiguous');
  const resolved = service.readSerial('a', 'H');
  assert.equal(resolved.identity, 'read');
  assert.equal(service.claim('short', 'r').status, 'approved');
});

test('读数覆盖不足时按覆盖长度拒绝', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 4], steady: true },
      { end: 'b', session: 'r', mount: 1, span: [1, 5], steady: true },
    ],
    requests: { long: { ends: ['a', 'b'], duration: 4.5 } },
  });
  const claim = service.claim('long', 'r');
  assert.notEqual(claim.status, 'approved');
  assert.equal(claim.coverage, 3);
  assert.ok(claim.problems.some(item => item.code === 'COVERAGE_SHORT'));
});

test('未报告的 steady 不能凑成同一次保持', () => {
  const service = fresh({
    messages: [
      { end: 'a', session: 'r', mount: 1, span: [1, 5], steady: true },
      { end: 'b', session: 'r', mount: 1, span: [1, 5] },
    ],
  });
  const claim = service.claim('transfer', 'r');
  assert.equal(claim.status, 'partial');
  assert.ok(claim.problems.some(item => item.code === 'NOT_STEADY'));
});
