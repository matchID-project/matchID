import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

export const privateFile = stat => stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600;
export const windowName = /^window-[a-zA-Z0-9]{12}$/;

// These two predicates also run inside the standalone pod reader.
export function validCutoff(until, reference) {
  const deadline = Date.parse(until);
  const remaining = deadline - reference;
  return remaining > 0 && remaining <= 26 * 3600_000 &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(until) &&
    new Date(deadline).toISOString() === until.replace('Z', '.000Z');
}

export function clocksAgree(utcMs, elapsedMs) {
  return Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && utcMs >= 0 &&
    Math.abs(utcMs - elapsedMs) <= 2000 + elapsedMs * 0.01;
}

export function validateWindow(binding, directory) {
  const {windowId, context, pod, uid, start, since, until, series} = binding;
  if (!windowName.test(windowId) || basename(directory) !== windowId ||
      !context || !pod || !uid || !series ||
      !(Date.parse(start) <= Date.parse(since)) || !validCutoff(until, Date.parse(since))) throw new Error();
  return binding;
}

export async function readWindow(directory) {
  const path = join(directory, '.window.json');
  if (!privateFile(await lstat(path))) throw new Error();
  return validateWindow(JSON.parse(await readFile(path, 'utf8')), directory);
}

const object = part => {
  const value = JSON.parse(part);
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

export function replayable(body, items) {
  if (typeof body !== 'string' || !body.endsWith('\n')) return false;
  const parts = body.slice(0, -1).split('\n');
  if (parts.length % 2 || (items !== undefined && parts.length !== items * 2)) return false;
  try {
    return parts.every(object);
  } catch {
    // Parser diagnostics can contain request text.
    return false;
  }
}

export function validateSearch({method, endpoint, route, engineMs, body, series, cursorIn, cursorOut, status}) {
  if (!Number.isFinite(engineMs) || engineMs < 0 || typeof body !== 'string' ||
      typeof route !== 'string' || !/^(GET|POST|HEAD) \/deces\/api\/v1\/(search|id\/:id|agg|updated|version)$/.test(route) ||
      typeof endpoint !== 'string' || !/^\/[a-zA-Z0-9_./-]+(?:\?[^\s#]+)?$/.test(endpoint)) throw new Error();
  const [path, query] = endpoint.split('?');
  const continuation = path === '/_search/scroll';
  const search = /^\/(?:[\w-][\w.-]*\/)?_search$/.test(path);
  if (!Number.isInteger(status) || (status !== 0 && (status < 100 || status > 599))) throw new Error();
  if (cursorOut !== undefined && (typeof cursorOut !== 'string' || !/^[a-f0-9]{64}$/.test(cursorOut) ||
      !(continuation || (search && new URLSearchParams(query).get('scroll'))))) throw new Error();
  if (continuation) {
    const id = JSON.parse(body)?.scroll_id;
    if (method !== 'POST' || typeof id !== 'string' || !id.trim() ||
        cursorIn !== createHash('sha256').update(series + '\0' + id).digest('hex')) throw new Error();
    return;
  }
  if (cursorIn !== undefined) throw new Error();
  if (method === 'GET' && body === '' && /^\/(?:[\w-][\w.-]*\/_count|_cat\/indices\/[\w-][\w.-]*)$/.test(path)) return;
  if (method === 'POST') {
    if (/^\/(?:[\w-][\w.-]*\/)?_msearch$/.test(path) && replayable(body)) return;
    if (search && object(body)) return;
  }
  throw new Error();
}
