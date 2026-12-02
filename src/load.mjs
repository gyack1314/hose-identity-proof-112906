import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const decode = new TextDecoder('utf-8', { fatal: true });

function describe(path) {
  return path;
}

function parseJson(text, path) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${describe(path)}：JSON 解析失败（${error.message}）`, { cause: error });
  }
}

function assertCaseShape(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${describe(path)}：资料应为对象`);
  }
  return value;
}

export async function loadCaseFile(path) {
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`找不到资料 ${path}`);
    throw error;
  }
  let text;
  try {
    text = decode.decode(bytes);
  } catch (error) {
    throw new Error(`${describe(path)}：不是有效的 UTF-8 文本`, { cause: error });
  }
  if (!text.trim()) throw new Error(`${describe(path)}：空资料`);
  return assertCaseShape(parseJson(text, path), path);
}

export async function loadCaseDirectory(path) {
  const names = await readdir(path);
  const cases = names.filter(name => name.endsWith('.json')).sort();
  if (cases.length !== 1) {
    throw new Error(`${path}：资料目录应恰好包含一份 .json 试验资料，实际找到 ${cases.length} 份`);
  }
  const file = join(path, cases[0]);
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`${describe(file)}：不是普通文件`);
  return loadCaseFile(file);
}
