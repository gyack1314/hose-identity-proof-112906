import { fail } from './errors.mjs';

export function object(value, what) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${what} 应为对象`);
  }
  return value;
}

export function array(value, what) {
  if (!Array.isArray(value)) fail(`${what} 应为数组`);
  return value;
}

export function text(value, what) {
  if (typeof value !== 'string' || !value.trim()) fail(`${what} 应为非空字符串`);
  return value;
}

export function finite(value, what) {
  if (typeof value === 'boolean' || value === null || value === '') {
    fail(`${what} 应为有限数字`);
  }
  const number = Number(value);
  if (!Number.isFinite(number)) fail(`${what} 应为有限数字`);
  return number;
}

export function integer(value, what) {
  const number = finite(value, what);
  if (!Number.isInteger(number)) fail(`${what} 应为整数`);
  return number;
}

export function mountNumber(value, what = '安装代次') {
  const number = integer(value, what);
  if (number < 1) fail(`${what} 应为正整数`);
  return number;
}

export function span(value, what = 'span') {
  if (!Array.isArray(value) || value.length !== 2) fail(`${what} 应为 [开始, 结束]`);
  const start = finite(value[0], `${what} 开始`);
  const end = finite(value[1], `${what} 结束`);
  if (!(end > start)) fail(`${what} 结束必须晚于开始`);
  return [start, end];
}

export function uniqueStrings(value, what) {
  const list = array(value, what);
  if (!list.length) fail(`${what} 不能为空`);
  const seen = new Set();
  for (const item of list) {
    text(item, `${what} 内的条目`);
    if (seen.has(item)) fail(`${what} 内重复引用 ${item}`);
    seen.add(item);
  }
  return list;
}

export function mergeIntervals(intervals) {
  const sorted = intervals
    .map(([start, end]) => [start, end])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function intersectIntervals(left, right) {
  const a = mergeIntervals(left);
  const b = mergeIntervals(right);
  const result = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i][0], b[j][0]);
    const end = Math.min(a[i][1], b[j][1]);
    if (start < end) result.push([start, end]);
    if (a[i][1] < b[j][1]) i += 1;
    else j += 1;
  }
  return result;
}

export function coveredLength(intervals) {
  return mergeIntervals(intervals).reduce((total, [start, end]) => total + (end - start), 0);
}
