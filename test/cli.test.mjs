import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCaseDirectory, loadCaseFile } from '../src/load.mjs';
import { runCase } from '../src/model.mjs';

const entry = fileURLToPath(new URL('../src/app.mjs', import.meta.url));
const bundled = fileURLToPath(new URL('../inputs/case.json', import.meta.url));

async function workspace(t) {
  const folder = await mkdtemp(join(tmpdir(), 'hose-case-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test('内置案例可加载并给出两个独立设备时段', async () => {
  const source = await loadCaseFile(bundled);
  const { report } = runCase(source);
  assert.deepEqual(Object.keys(report.sessions), ['r', 's']);
  assert.equal(report.sessions.r.claims.length, 1);
  assert.equal(report.sessions.s.claims.length, 1);
});

test('内置案例展示标签相同但序号被换位：r 不能完成双侧，s 可以', async () => {
  const { report } = runCase(await loadCaseFile(bundled));
  const r = report.sessions.r.claims[0];
  const s = report.sessions.s.claims[0];
  assert.notEqual(r.status, 'approved');
  assert.deepEqual(r.acceptedEnds, ['a']);
  assert.equal(s.status, 'approved');
  assert.deepEqual(s.acceptedEnds, ['a', 'b']);
  assert.equal(report.snapshotAudit.before.match, true);
  assert.equal(report.snapshotAudit.during.match, true);
  assert.equal(report.snapshotAudit.after.match, true);
});

test('命令行从另一个目录启动也能输出 JSON 报告', async () => {
  const got = spawnSync(process.execPath, [entry, bundled], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  const report = JSON.parse(got.stdout);
  assert.equal(report.sessions.r.claims[0].status, 'partial');
});

test('命令行接受资料目录，并要求其中恰好一份 JSON', async t => {
  const folder = await workspace(t);
  const ok = spawnSync(process.execPath, [entry, folder], { encoding: 'utf8' });
  assert.equal(ok.status, 1);
  assert.match(ok.stderr, /恰好包含一份/);

  await writeFile(join(folder, 'one.json'), JSON.stringify({ hoses: { H: { label: 'x' } } }));
  const loaded = await loadCaseDirectory(folder);
  assert.deepEqual(loaded.hoses, { H: { label: 'x' } });
});

test('资料目录里嵌套子目录不会被当作资料', async t => {
  const folder = await workspace(t);
  await mkdir(join(folder, 'inner'));
  await writeFile(join(folder, 'inner', 'case.json'), '{}');
  await assert.rejects(loadCaseDirectory(folder), /恰好包含一份/);
});

test('损坏的 JSON 指出具体文件', async t => {
  const folder = await workspace(t);
  const file = join(folder, 'bad.json');
  await writeFile(file, '{');
  await assert.rejects(loadCaseFile(file), /bad\.json/);
  const got = spawnSync(process.execPath, [entry, file], { encoding: 'utf8' });
  assert.equal(got.status, 1);
  assert.match(got.stderr, /bad\.json/);
});

test('非 UTF-8 或空资料被拒绝', async t => {
  const folder = await workspace(t);
  const binary = join(folder, 'binary.json');
  await writeFile(binary, Buffer.from([0xff, 0xfe]));
  await assert.rejects(loadCaseFile(binary), /UTF-8/);
  const empty = join(folder, 'empty.json');
  await writeFile(empty, '   ');
  await assert.rejects(loadCaseFile(empty), /空资料/);
});

test('缺少资料时给出清晰错误', async () => {
  await assert.rejects(loadCaseFile('/definitely/not/here.json'), /找不到资料/);
});
