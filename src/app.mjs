#!/usr/bin/env node
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCase } from './model.mjs';
import { loadCaseFile, loadCaseDirectory } from './load.mjs';

async function pathKind(path) {
  try {
    const info = await stat(path);
    return info.isDirectory() ? 'directory' : 'file';
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`找不到资料 ${path}`);
    throw error;
  }
}

async function load(path) {
  return (await pathKind(path)) === 'directory' ? loadCaseDirectory(path) : loadCaseFile(path);
}

export async function runFromPath(target) {
  return runCase(await load(resolve(target)));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const target = process.argv[2];
    if (!target) throw new Error('用法：node ' + basename(process.argv[1]) + ' <case.json|资料目录>');
    const path = resolve(target);
    const { report } = runCase(await load(path));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
