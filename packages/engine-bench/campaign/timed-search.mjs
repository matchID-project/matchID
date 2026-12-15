export function timedSearchUrl(url, index, operation = '_search', engine) {
  // ES 8.6.1 rejects request_cache on the _msearch URL. Every item must set
  // request_cache in its NDJSON header instead.
  const cache = operation === '_msearch' && engine === 'es' ? '' : '?request_cache=false';
  return `${url.replace(/\/$/, '')}/${encodeURIComponent(index)}/${operation}${cache}`;
}

export async function postSearch(url, body, signal, ndjson = false) {
  const response = await fetch(url, {
    method: 'POST', body, signal, redirect: 'error',
    headers: { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
  });
  return { status: response.status, text: await response.text() };
}
