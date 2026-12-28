// Compile the pinned, local pure builder graph in memory. Keep controller,
// logger and engine client side effects outside the oracle.
import { createRequire } from 'node:module';
import { realpathSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
const require = createRequire(
  new URL('../../deces-backend/package.json', import.meta.url),
);
// REFRAME_TYPESCRIPT pins the compiler by absolute path, as REFRAME_NODE does
// for the interpreter, so that an empty PATH does not disable the contract.
export let compiler;
function typescript() {
  if (process.env.REFRAME_TYPESCRIPT)
    return require((compiler = process.env.REFRAME_TYPESCRIPT));
  try {
    return require((compiler = require.resolve('typescript')));
  } catch {
    const path = process.env.PATH?.split(':')
      .map((dir) => join(dir, 'tsc'))
      .find((p) => existsSync(p));
    if (!path) throw Error('TypeScript compiler required');
    compiler = join(dirname(realpathSync(path)), '../lib/typescript.js');
    return require(compiler);
  }
}
const ts = typescript();
import { readFileSync } from 'node:fs';
import { check, digest } from './reframe.mjs';
import { request, aggregation } from './contracts.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
const source = new URL('../../deces-backend/src/', import.meta.url);
const files = [
  'masks',
  'queries',
  'fieldsWithQueries',
  'models/requestInput',
  'buildRequest',
];
const modules = new Map(),
  inputs = [];
function compile(name) {
  if (modules.has(name)) return modules.get(name);
  check(files.includes(name));
  const code = readFileSync(new URL(name + '.ts', source), 'utf8');
  inputs.push([name, code]);
  const js = ts
    .transpileModule(code, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
      },
    })
    .outputText.replace(
      /from ['"]\.\.?\/([^'"]+)['"]/g,
      (_, dep) => "from '" + compile(dep) + "'",
    );
  const url =
    'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
  modules.set(name, url);
  return url;
}
modules.set(
  'logger',
  'data:text/javascript,export%20default%20%7Bwrite()%7B%7D%7D',
);
const { RequestInput } = await import(compile('models/requestInput'));
const { buildRequest } = await import(compile('buildRequest'));
export const builderDigest = digest(inputs);
export function backend(input) {
  const query = new RequestInput(input.aggs ? { ...input, size: 0 } : input);
  check(!query.errors.length, 'invalid synthetic input');
  if (input.afterKey !== undefined) query.afterKey = input.afterKey;
  const body = buildRequest(query);
  if (input.aggs)
    check(
      equal(body.aggs, aggregation(input, input.afterKey)),
      'aggregation mismatch',
    );
  return body;
}
export function expected(form, variant, positive = true) {
  const person = positive
    ? {}
    : {
        lastName: 'NoSuchFixture',
        firstName: 'NoSuchFixture',
        birthDate: '18790101',
        deathDate: '18790101',
      };
  if (form === 'F16' && variant === 6)
    return backend({ aggs: ['lastName'], aggsSize: 10000 });
  return request(form, variant, person, backend);
}
