import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const personalText = 'Private Name https://example.test/search?q=PrivateQuery';
const variables = {
  remote_addr: '192.0.2.1',
  time_local: '14/Dec/2026:12:00:00 +0000',
  request_method: 'GET',
  access_route: '/deces/api/v1/search',
  remote_user: personalText,
  http_x_forwarded_for: personalText,
  http_user_agent: `Firefox/137.0 ${personalText}`,
  access_forwarded: '-',
  access_browser: 'Firefox',
  server_protocol: 'HTTP/1.1',
  status: '200',
  body_bytes_sent: '8',
  request_time: '0.002',
  upstream_response_time: '0.001',
  upstream_addr: '192.0.2.2:3000',
  upstream_status: '200',
  upstream_connect_time: '0.001',
  upstream_header_time: '0.001',
  limit_req_status: 'PASSED',
  pipe: '.',
  request: 'GET /search?q=PrivateIdentityMarker HTTP/1.1',
  request_uri: '/search?q=PrivateIdentityMarker',
  uri: '/PrivateIdentityMarker',
  http_referer: 'https://example.test/search?q=PrivateIdentityMarker',
};

describe.each(['nginx-run.template', 'nginx-dev.template'])('%s access logs', template => {
  const source = readFileSync(resolve('nginx', template), 'utf8');
  const format = (name, overrides = {}) => {
    const [, directive] = source.match(new RegExp(`log_format ${name} (?:escape=json )?([\\s\\S]+?);`));
    return Array.from(directive.matchAll(/'([^']*)'/g), ([, fragment]) => fragment)
      .join('').replace(/\$(\w+)/g, (_, name) => ({...variables, ...overrides})[name] ?? `unexpected variable ${name}`);
  };

  it('formats the entire text record without personal text in the client fields', () => {
    expect(format('main')).toBe('192.0.2.1 - - [14/Dec/2026:12:00:00 +0000] "GET /deces/api/v1/search HTTP/1.1" 200 8 "-" "Firefox" "-" 0.002 0.001 .');
    expect(format('main', {access_forwarded: '2001:db8::10'}))
      .toBe('192.0.2.1 - - [14/Dec/2026:12:00:00 +0000] "GET /deces/api/v1/search HTTP/1.1" 200 8 "-" "Firefox" "2001:db8::10" 0.002 0.001 .');
    expect(source).toMatch(/map \$http_user_agent \$access_browser \{\s+default Other;/);
  });

  it('formats the entire JSON record using the route template and fixed metrics', () => {
    expect(JSON.parse(format('main_json'))).toEqual({nginx: {
      remote_addr: '192.0.2.1',
      time_local: '14/Dec/2026:12:00:00 +0000',
      request_time: 0.002,
      request_method: 'GET',
      route: '/deces/api/v1/search',
      status: 200,
      body_bytes_sent: 8,
      upstream_addr: '192.0.2.2:3000',
      upstream_status: '200',
      upstream_response_time: '0.001',
      pipe: '.',
    }});
  });

  it('logs failures as JSON with quoted upstream timings, including retries', () => {
    expect(JSON.parse(format('failure_json', {
      status: '502', upstream_status: '504, 502', upstream_connect_time: '0.001, -',
      upstream_header_time: '-, -', upstream_response_time: '1.000, 0.001',
    }))).toEqual({nginx_failure: {
      route: '/deces/api/v1/search',
      status: 502,
      upstream_status: '504, 502',
      upstream_connect_time: '0.001, -',
      upstream_header_time: '-, -',
      upstream_response_time: '1.000, 0.001',
      limit_req_status: 'PASSED',
    }});
    expect(source).toMatch(/error_log\s+\S+\s+warn;/);
    expect(source).not.toMatch(/error_log\s+\/dev\/null/);
    expect(source).toMatch(/access_log\s+\S+\s+failure_json if=\$log_failure;/);
  });
});
