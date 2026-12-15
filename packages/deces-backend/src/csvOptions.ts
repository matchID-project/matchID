import iconv from 'iconv-lite';
import { parse } from '@fast-csv/parse';
import { bulkSearchFields as csvFields, type Block } from './models/requestInput';

export { csvFields };

const blockFields = new Set([...csvFields, 'fullText', 'name']);
export const isBlockJson = (value: string): boolean => /^\s*(?:[\[{]|null\s*$)/.test(value);

export const readCsvBlock = (value: unknown): Block | undefined => {
  const block = typeof value === 'string' ? JSON.parse(value) as Partial<Block> : value as Partial<Block>;
  if (block === null) return;
  if (!Array.isArray(block?.scope) || !block.scope.every(field => blockFields.has(field)) ||
    !Number.isSafeInteger(block.minimum_match) ||
    (block.should !== undefined && typeof block.should !== 'boolean')) {
    throw new Error('Invalid CSV block option');
  }
  return {scope: block.scope, minimum_match: block.minimum_match, should: block.should};
};

const csvColumnOptions = (data: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(csvFields.flatMap(field => {
    const value = data[field];
    return typeof value === 'string' && value ? [[field, value]] : [];
  }));

const multiline = (value: string): boolean => /[\r\n]/.test(value);
const needsHeader = (field: string, value: string): boolean =>
  multiline(value) || (field === 'block' && isBlockJson(value));

export const needsCsvHeaderEvidence = (data: Record<string, unknown>): boolean =>
  data.csvMappingsVerified !== true && Object.entries(csvColumnOptions(data)).some(([field, value]) =>
    needsHeader(field, value));

export const projectCsvColumns = (data: Record<string, unknown>, headers: string[]): Record<string, string> => {
  const map = data.mapField as Record<string, string> | undefined;
  return Object.fromEntries(Object.entries(csvColumnOptions(data)).filter(([field, value]) => {
    if (data.csvMappingsVerified !== true) {
      if (!needsHeader(field, value)) return true;
      if (!headers.includes(value)) return false;
      // A normalized default can match another column's header in jobs that used the stored map.
      return field !== 'block' || !data.csvLifecycleVersion || !map || map[value] === 'block';
    }
    if (field === 'block' && isBlockJson(value)) {
      // The verified upload records block columns in the map and stores defaults separately.
      return map?.[value] === 'block';
    }
    return true;
  }));
};

export const csvColumnMap = (columns: Record<string, string>): Record<string, string> =>
  Object.fromEntries(csvFields.map(field => [columns[field] || field, field]));

const numericOption = (value: unknown, integer = true): value is string | number => {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
      ? Number(value) : NaN;
  return Number.isFinite(parsed) && (!integer || (Number.isSafeInteger(parsed) && parsed >= 0));
};

const readNumber = (value: unknown, fallback?: number, integer = true): number | undefined => {
  if (value === undefined || value === '') return fallback;
  if (typeof value !== 'string' || !numericOption(value, integer)) throw new Error('Invalid numeric CSV option');
  return Number(value);
};

const parserCharacter = (value: unknown): value is string => typeof value === 'string' && value.length === 1;
const charsetAliases = new Map([
  ['ansi_x3.4-1968', 'ascii'],
  ['ansi_x3.4-1986', 'ascii'],
  ['ansi_x3.4', 'ascii'],
  ['iso_646.irv:1991', 'ascii'],
  ['tis620.2529-1', 'tis620'],
  ['tis620.2533-0', 'tis620'],
]);
export const resolveCsvEncoding = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return;
  const label = value.toLowerCase();
  const name = charsetAliases.get(label) ?? label.replace(/^iso[_-]?8859[-_]?(\d{1,2}):\d{4}$/, 'iso-8859-$1');
  if (/^[a-z0-9_-]+$/.test(name) && iconv.encodingExists(name.replace('windows-', 'win'))) return name;
};
const csvQuote = (value: unknown): value is string | null => value === null || parserCharacter(value);

const csvDateMask = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^(?:yyyy|YYYY|MM|mm|dd|DD)(?:[ ./-]?(?:yyyy|YYYY|MM|mm|dd|DD)){0,2}$/.test(value)) return false;
  const tokens = value.toLowerCase().match(/yyyy|mm|dd/g);
  return tokens.includes('yyyy') && new Set(tokens).size === tokens.length;
};

export const resolveCsvDateFormat = (options: {dateFormat?: unknown; dateFormatA?: unknown}): string =>
  [options.dateFormatA, options.dateFormat].find(csvDateMask) ?? 'dd/MM/yyyy';

export const projectCsvParserOptions = (data: Record<string, unknown>): Record<string, string | number | null> => {
  const validators = {
    sep: parserCharacter, escape: parserCharacter, quote: csvQuote,
    dateFormatA: csvDateMask, skipLines: numericOption, candidateNumber: numericOption,
    pruneScore: (value: unknown) => numericOption(value, false),
  };
  const options = Object.fromEntries(Object.entries(validators).flatMap(([field, valid]) =>
    valid(data[field]) ? [[field, data[field]]] : []));
  const encoding = resolveCsvEncoding(data.encoding);
  return encoding ? {...options, encoding} : options;
};

export const projectCsvRetention = (value: unknown): string | number | undefined =>
  numericOption(value) ? value : undefined;

interface CsvParserOptions {
  sep: string;
  escape: string;
  quote: string | null;
  skipLines: number;
}

export const createCsvParser = (options: CsvParserOptions, maxRows?: number) => parse({
  delimiter: options.sep,
  headers: true,
  ignoreEmpty: true,
  encoding: 'utf8',
  escape: options.escape,
  quote: options.quote,
  skipLines: options.skipLines,
  strictColumnHandling: true,
  maxRows,
});

export const readCsvHeaders = async (input: Iterable<Buffer> | AsyncIterable<Buffer>, options: CsvParserOptions & {encoding: string}): Promise<string[]> => {
  const parser = createCsvParser(options, 1);
  const decoder = iconv.getDecoder(options.encoding.replace('windows-', 'win'));
  let headers: string[];
  parser.once('headers', value => { headers = value; });
  // Write and end callbacks reject the promise below.
  parser.on('error', () => {});
  const write = (line: string) => new Promise<void>((resolve, reject) =>
    parser.write(Buffer.from(line), error => error ? reject(error) : resolve()));
  let afterCarriageReturn = false;
  try {
    for await (const chunk of input) {
      const decoded = decoder.write(chunk);
      // Feed physical lines separately so errors in data rows cannot hide the header.
      for (const [line] of decoded.matchAll(/[^\r\n]*(?:\r\n|[\r\n])|[^\r\n]+/g)) {
        // fast-csv waits for another character before accepting a trailing CR as a line break.
        const split = afterCarriageReturn ? (line.codePointAt(0) > 0xFFFF ? 2 : 1) : 0;
        if (split) {
          await write(line.slice(0, split));
          if (headers) break;
        }
        if (line.length > split) await write(line.slice(split));
        if (headers) break;
        afterCarriageReturn = line.endsWith('\r');
      }
      if (headers) break;
    }
    if (!headers) {
      await new Promise<void>((resolve, reject) =>
        parser.end(Buffer.from(decoder.end() ?? ''), (error?: Error) => error ? reject(error) : resolve()));
    }
    return headers ?? [];
  } finally {
    parser.destroy();
  }
};

function* csvUploadChunks(file: Buffer): Iterable<Buffer> {
  for (let offset = 0; offset < file.length; offset += 4096) yield file.subarray(offset, offset + 4096);
}

export const readCsvOptions = async (body: Record<string, unknown>, file: Buffer) => {
  for (const field of [...csvFields, 'sep', 'encoding', 'escape', 'quote', 'dateFormat', 'dateFormatA', 'webhook', 'webhookUrl']) {
    if (body[field] !== undefined && typeof body[field] !== 'string') throw new Error('Invalid text CSV option');
  }
  const text = (field: string): string | undefined => body[field] as string | undefined;
  const columns = csvColumnOptions(body);
  const sep = text('sep') || ',';
  const encoding = resolveCsvEncoding(text('encoding') || 'utf8');
  const escape = text('escape') || '"';
  const quote = text('quote') === 'null' ? null : text('quote') || '"';
  if (!parserCharacter(sep) || !parserCharacter(escape) || !csvQuote(quote) || !encoding) {
    throw new Error('Invalid CSV parser option');
  }
  for (const field of ['dateFormat', 'dateFormatA']) {
    if (text(field) && !csvDateMask(text(field))) throw new Error('Invalid CSV date format');
  }
  const skipLines = readNumber(body.skipLines, 0);
  let blockDefault: Block | undefined;
  if (Object.keys(columns).length) {
    const headers = await readCsvHeaders(csvUploadChunks(file), {sep, encoding, escape, quote, skipLines}).catch(() => []);
    for (const [field, value] of Object.entries(columns)) {
      if (headers.includes(value)) continue;
      if (field !== 'block' || !isBlockJson(value)) {
        // Some clients supply the trimmed spelling of a header with trailing spaces.
        const matches = headers.filter(header => header?.trim() === value);
        if (matches.length === 1) {
          columns[field] = matches[0];
          continue;
        }
      }
      if (field !== 'block') throw new Error('Invalid CSV column mapping');
      blockDefault = readCsvBlock(value);
      delete columns.block;
    }
  }
  const retention = body.tmpfilePersistence === 'undefined' ? undefined : body.tmpfilePersistence;
  return {
    ...columns,
    size: columns.size || 10,
    block: blockDefault ? JSON.stringify(blockDefault) : columns.block,
    mapField: csvColumnMap({...columns, size: columns.size || '10'}),
    csvMappingsVerified: true,
    sep, encoding, escape, quote,
    dateFormat: text('dateFormat') || undefined,
    dateFormatA: text('dateFormatA') || undefined,
    chunkSize: readNumber(body.chunkSize, 50) || 50,
    skipLines,
    candidateNumber: readNumber(body.candidateNumber, 1),
    pruneScore: readNumber(body.pruneScore, undefined, false),
    tmpfilePersistence: Math.max(60_000, readNumber(retention, Number(process.env.BACKEND_TMPFILE_PERSISTENCE) || 8 * 60 * 60_000)),
    webhook: text('webhook') || text('webhookUrl'),
  };
};
