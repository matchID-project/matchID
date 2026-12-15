const messages = {
  MALFORMED_CSV: 'Malformed CSV',
  COLUMN_HEADER_MISMATCH: 'CSV column header mismatch',
  INVALID_BLOCK_JSON: 'Invalid JSON in column block',
  INVALID_BIRTH_GEOPOINT_JSON: 'Invalid JSON in column birthGeoPoint',
  INVALID_DEATH_GEOPOINT_JSON: 'Invalid JSON in column deathGeoPoint',
  INVALID_BIRTH_DATE: 'Invalid date in column birthDate',
  INVALID_DEATH_DATE: 'Invalid date in column deathDate',
  INVALID_LAST_SEEN_ALIVE_DATE: 'Invalid date in column lastSeenAliveDate',
  CHUNK_PROCESSING_FAILED: 'Could not match CSV rows',
  CSV_PROCESSING_FAILED: 'Could not process CSV',
  CSV_RESULTS_READ_FAILED: 'Could not read CSV results',
};

export type CsvErrorCode = keyof typeof messages;

export const safeCsvRow = (row: unknown): number | undefined =>
  typeof row === 'number' && Number.isSafeInteger(row) && row > 0 ? row : undefined;

export class CsvFailure extends Error {
  readonly row: number | undefined;

  constructor(readonly code: CsvErrorCode, row?: unknown) {
    const safeRow = safeCsvRow(row);
    super(safeRow === undefined ? code : `${code}:${safeRow}`);
    this.row = safeRow;
    this.stack = undefined;
  }
}

export const readCsvFailure = (reason: unknown, fallback: CsvErrorCode): CsvFailure => {
  const match = typeof reason === 'string' && /^([A-Z_]+)(?::([1-9][0-9]{0,15}))?$/.exec(reason);
  if (match && match[0] === reason && Object.prototype.hasOwnProperty.call(messages, match[1])) {
    return new CsvFailure(match[1] as CsvErrorCode, match[2] === undefined ? undefined : Number(match[2]));
  }
  return new CsvFailure(fallback);
};

export interface CsvFailureDetails {
  code: CsvErrorCode;
  /** @isLong @minimum 1 */
  row?: number;
  msg: string;
}

export interface BulkResultFailure extends CsvFailureDetails {
  status: 'failed';
}

export interface BulkResultCancellation {
  msg: string;
}

export const csvFailureResponse = ({code, row}: CsvFailure): CsvFailureDetails => ({
  code,
  row,
  msg: row === undefined ? messages[code] : `${messages[code]} at row ${row}`,
});
