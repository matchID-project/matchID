import { createReadStream, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';
import { terminalReader, timeIndex } from './index-clock.mjs';
import { check } from './reframe.mjs';
import { scanDataprep } from './scale-index-validation.mjs';

const recipe = 'scale_expected';
const dataset = 'scale_expected_csv';
const projectFile = join('recipes', 'deces_dataprep.yml');
const logDir = '/ram/root/matchID/log';
const output = '/ram/root/run/scratch/scale-expected.csv';
const expectedIds = '/ram/expected-uids';
// On kiri, the full invented input took under 23 seconds including writing the UID set,
// with two recipe threads and a 1.5 CPU cap.
const recipeSeconds = 180;

export async function countRawInput(dir) {
  const files = readdirSync(dir).filter((name) => /^deces-(1975|2000)\.txt\.gz$/.test(name));
  check(files.length > 0);
  const seen = new Set();
  let inputRows = 0;
  const record = (line) => {
    seen.add(line);
    inputRows++;
  };
  for (const file of files) {
    await pipeline(createReadStream(join(dir, file)), createGunzip(), async (chunks) => {
      let tail = '';
      for await (const chunk of chunks) {
        // Latin-1 preserves each byte, including trailing spaces and CR.
        const lines = (tail + chunk.toString('latin1')).split('\n');
        tail = lines.pop();
        for (const line of lines) record(line);
      }
      if (tail) record(tail);
    });
  }
  return { inputRows, rawExtraCopies: inputRows - seen.size };
}

export function configureExpectedRecipe(project) {
  const source = readFileSync(join(project, projectFile), 'utf8');
  // Reuse the deployed parsing, normalization, UID generation and RGPD join.
  // The suffix only tags excluded rows and writes a private, engine-free CSV.
  const cutoff = '\n      #filter invalid chars (resulting in utf8 bugs)';
  const [prefix, rest, ...extra] = source.split(cutoff);
  check(!extra.length && prefix.includes('dataset: oppositions_rgpd') &&
    rest?.includes('df.drop(df[df[\'OPPOSITION_RGPD\']!=""].index, inplace=True)'));
  const copy = prefix
    .replace('  deces_dataprep:\n', '  ' + recipe + ':\n')
    .replace('dataset: deces_index', 'dataset: ' + dataset)
    .replace('!ENV ${RECIPE_THREADS}', '2')
    .replace('!ENV ${RECIPE_QUEUE}', '3');
  check(copy !== prefix && copy.includes('  ' + recipe + ':\n') && copy.includes('dataset: ' + dataset));
  writeFileSync(join(project, 'recipes', recipe + '.yml'), copy + `
      - replace:
          select: ^OPPOSITION_RGPD$
          regex:
            - '(?s)^.+$': '1'
connectors:
  scale_expected_files:
    type: filesystem
    directory: /run/scratch
datasets:
  ${dataset}:
    connector: scale_expected_files
    table: scale-expected.csv
    type: csv
    header: false
    names: [UID, OPPOSITION_RGPD]
`);
}

export async function countRecipeRows(file, raw, outputRows) {
  const all = new Set(), eligible = new Set();
  let rows = 0, eligibleRows = 0;
  const input = createReadStream(file);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      // The pinned pandas CSV writer formats the recipe's ASCII bytes as b'…'.
      const match = /^b'([A-Za-z0-9_-]{12})';(1?)$/.exec(line);
      check(match);
      const [, uid, excluded] = match;
      rows++;
      all.add(uid);
      if (!excluded) {
        eligibleRows++;
        eligible.add(uid);
      }
    }
  } finally {
    input.destroy();
  }
  const additionalUidCopies = raw.inputRows - raw.rawExtraCopies - all.size;
  check(rows === outputRows && rows >= raw.inputRows && additionalUidCopies >= 0 && eligible.size > 0);
  return {
    counts: { ...raw, additionalUidCopies, oppositionExcludedUids: all.size - eligible.size,
      eligibleRows, expectedRecords: eligible.size },
    ids: [...eligible].sort().join(''),
  };
}

async function expected(raw) {
  const reader = terminalReader(logDir, recipe);
  check(!reader.poll());
  const api = 'http://127.0.0.1:8081/matchID/api/v0';
  // The readiness file precedes the API's bind. Only retry the readiness GET.
  const deadline = performance.now() + 20000;
  while (true) {
    const ready = await fetch(api + '/connectors/', {
      redirect: 'error', signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    if (ready?.ok) {
      await ready.body?.cancel();
      break;
    }
    await ready?.body?.cancel();
    check(performance.now() < deadline);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const trigger = async () => {
    const response = await fetch(api + '/recipes/' + recipe + '/run', {
      method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    check(response.ok && (await response.json()).status === 'new job');
  };
  const { request } = await timeIndex(reader, trigger, recipeSeconds);
  await request;
  const log = await scanDataprep(logDir, 0, { recipe, dataset });
  check(log.inputRows === raw.inputRows && log.outputRows !== null &&
    Object.values(log.counts).every((count) => count === 0));
  const { counts, ids } = await countRecipeRows(output, raw, log.outputRows);
  writeFileSync(expectedIds, ids, { mode: 0o600 });
  console.log(JSON.stringify(counts));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, arg] = process.argv.slice(2);
  try {
    if (mode === 'raw') console.log(JSON.stringify(await countRawInput(arg)));
    else if (mode === 'configure') configureExpectedRecipe(arg);
    else if (mode === 'expected') await expected(JSON.parse(arg));
    else throw Error('invalid input count mode');
  } catch {
    console.error('scale input count unavailable');
    process.exitCode = 1;
  } finally {
    if (mode === 'expected') rmSync(output, { force: true });
  }
}
