import { lstat, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

export const privateFile = stat => stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600;
export const windowName = /^window-[a-zA-Z0-9]{12}$/;

export function validateWindow(binding, directory) {
  const {windowId, context, pod, uid, start, since, until, series} = binding;
  if (!windowName.test(windowId) || basename(directory) !== windowId ||
      !context || !pod || !uid || !series ||
      !(Date.parse(start) <= Date.parse(since) && Date.parse(since) < Date.parse(until))) throw new Error();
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

export function validateSearch({method, endpoint, route, engineMs, body}) {
  if (!Number.isFinite(engineMs) || engineMs < 0 || typeof body !== 'string' ||
      typeof route !== 'string' || !/^(GET|POST|HEAD) \/deces\/api\/v1\/(search|id\/:id|agg|updated|version)$/.test(route) ||
      typeof endpoint !== 'string' || !/^\/[a-zA-Z0-9_./-]+(?:\?[^\s#]+)?$/.test(endpoint)) throw new Error();
  const [path] = endpoint.split('?');
  if (method === 'GET' && body === '' && /^\/(?:[\w-][\w.-]*\/_count|_cat\/indices\/[\w-][\w.-]*)$/.test(path)) return;
  if (method === 'POST') {
    if (/^\/(?:[\w-][\w.-]*\/)?_msearch$/.test(path) && replayable(body)) return;
    if (/^\/(?:(?:[\w-][\w.-]*\/)?_search|_search\/scroll)$/.test(path) && object(body)) return;
  }
  throw new Error();
}
