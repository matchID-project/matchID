import express, {
  Response as ExResponse,
  Request as ExRequest,
  NextFunction,
} from "express";
import { ValidateError } from 'tsoa';
import { JsonWebTokenError } from 'jsonwebtoken';
import morgan from 'morgan';
import { performance } from 'node:perf_hooks';
import { RegisterRoutes } from './routes/routes';
import loggerStream from './logger';
import type { SearchAccessLog } from './searchAccessLog';
import { copyActive, recordUserResponse } from './searchCopy';
import crypto from 'crypto';
import { isIP } from 'node:net';
import { router as documentation } from './controllers/documentation';
// Manually telling tsoa which controllers to use in the app entry file, route generation faster
import "./controllers/search.controller";
import "./controllers/bulk.controller";
import "./controllers/aggregation.controller";
import "./controllers/status.controller";
import "./controllers/job.controller";
import "./controllers/auth.controller";
import "./controllers/webhook.controller";

const log = (json:any) => {
  loggerStream.write(JSON.stringify({
    "backend": {
      "server-date": new Date(Date.now()).toISOString(),
      ...json
    }
  }));
}

export const app = express();

app.enable('trust proxy');

const isLogAddress = (value: string | undefined): boolean =>
  Boolean(value && /^[0-9a-f:.]+$/i.test(value) && isIP(value));

const forwardedAddresses = (req: ExRequest): string | undefined => {
  const header = req.headers['x-forwarded-for'];
  const addresses = (Array.isArray(header) ? header.join(',') : header ?? '').split(',')
    .map(value => value.trim()).filter(isLogAddress);
  return addresses.length ? addresses.join(', ') : undefined;
};

const mailDomain = (user: string): string | undefined => {
  const [local, domain, extra] = user.split('@');
  if (local && extra === undefined && domain && domain.length <= 253 && domain === domain.trim() &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain)) {
    return domain.toLowerCase();
  }
};

const browserFamilies = [
  [/(?:bot|crawler|spider)\b/i, 'Bot'],
  [/\b(?:Edg|EdgA|EdgiOS|Edge)\//i, 'Edge'],
  [/\b(?:OPR|Opera)\//i, 'Opera'],
  [/\b(?:Chrome|Chromium|CriOS)\//i, 'Chrome'],
  [/\b(?:Firefox|FxiOS)\//i, 'Firefox'],
  [/\bSafari\//i, 'Safari'],
] as const;

const routeTemplate = (req: ExRequest): string => req.route?.path ?? 'unmatched';

const authMessages = new Map([
  ['No token provided', 'No token provided'],
  ['JWT does not contain required scope.', 'JWT does not contain required scope.'],
  ['jwt malformed', 'jwt malformed'],
  ['jwt expired', 'jwt expired'],
  ['jwt must be provided', 'jwt must be provided'],
  ['jwt must be a string', 'jwt must be a string'],
  ['jwt signature is required', 'jwt signature is required'],
  ['invalid token', 'invalid token'],
  ['invalid signature', 'invalid signature'],
  ['invalid algorithm', 'invalid algorithm'],
  ['jwt not active', 'jwt not active'],
  ['maxAge exceeded', 'maxAge exceeded'],
  ['invalid nbf value', 'invalid nbf value'],
  ['invalid exp value', 'invalid exp value'],
]);
const anonymousUsageExpired = /^No token provided and temporary anonymous usage expired, please register with email or wait \d+ hours$/;

// tsoa can include user-supplied object keys in paths (for example inside sort).
const validationFields = new Set(`requestBody body personA personB params q firstName lastName legalName sex
  birthDate birthCity birthLocationCode birthPostalCode birthDepartment birthCountry birthGeoPoint
  deathDate deathCity deathLocationCode deathPostalCode deathDepartment deathCountry deathGeoPoint deathAge
  lastSeenAliveDate latitude longitude distance source scroll scrollId size page fuzzy sort headerLang aggs aggsSize
  dateFormatA dateFormatB explain queueName jobsType jobId name id order accept authorization
  email otp grant_type username password scope url action status fields reviews rejectMsg`.split(/\s+/));

const validationDetails = (fields: ValidateError['fields']) => Object.keys(fields)
  .map(path => path.replace(/\.\d+(?=\.|$)|\[\d+\]/g, '[]'))
  .filter(path => path.split('.').every(field => validationFields.has(field.replace(/\[\]/g, ''))))
  .filter((path, index, paths) => paths.indexOf(path) === index)
  .map(field => ({field, code: 'INVALID_FIELD'}));

const parseJobHeader = (res: any) => {
  // Read the raw header: morgan >= 1.11 escapes token values, which breaks JSON.parse.
  const header = res.headersSent ? res.getHeader('Job') : undefined;
  if (typeof header !== 'string') return undefined;
  try {
    return JSON.parse(header);
  } catch {
    return undefined;
  }
}

const formatAsJson = (tokens: any, req: ExRequest & {user?: {user?: unknown}}, res: ExResponse) => {
  const searchAccessLog: SearchAccessLog | undefined = res.locals.searchAccessLog;
  // Includes engine calls completed before the response finished or the client disconnected.
  const engineTimeMs = searchAccessLog?.engineTimeMs;
  const user = typeof req.user?.user === 'string' ? req.user.user : '';
  const remoteAddress = [req.ip, req.socket.remoteAddress].find(isLogAddress);
  const agent = req.get('User-Agent');
  // While searches are copied, their access lines carry no connection data: addresses, account hash or mail domain.
  // The rest of the journal is unchanged, before and during the copy.
  const duringCopy = searchAccessLog !== undefined &&
    (searchAccessLog.copy !== undefined ? searchAccessLog.copy !== 'copyOff' : copyActive());
  return JSON.stringify({
    backend: {
      'remote-address': duringCopy ? undefined : remoteAddress,
      'forwarded-address': duringCopy ? undefined : forwardedAddresses(req),
      'server-date': tokens.date(req, res, 'iso'),
      'user': !duringCopy && user ? crypto.createHash('sha256').update(user).digest('hex').substring(0, 16) : undefined,
      'maildomain': !duringCopy && user ? mailDomain(user) : undefined,
      'response-time': +tokens['response-time'](req, res, 'iso'),
      method: tokens.method(req, res),
      url: routeTemplate(req),
      'http-version': tokens['http-version'](req, res),
      'status-code': +tokens.status(req, res),
      'content-length': +tokens.res(req, res, 'content-length'),
      'user-agent': agent ? browserFamilies.find(([pattern]) => pattern.test(agent))?.[1] ?? 'Other' : undefined,
      'job': parseJobHeader(res),
      'query-shape': searchAccessLog?.queryShape,
      'engine': searchAccessLog?.engine,
      'correlation-id': searchAccessLog?.correlationId,
      'engine-time-ms': engineTimeMs === undefined ? undefined : Math.round(engineTimeMs * 10) / 10,
      'hits': searchAccessLog?.hits ?? undefined,
      'page': searchAccessLog?.page,
      'size': searchAccessLog?.size
    },
  })
}

// Full response time of searches, with and without a copy to surch. CSV exports last as long as their download.
app.use((_req, res: ExResponse, next: NextFunction) => {
  const startedAt = performance.now();
  res.once('finish', () => {
    const copy = (res.locals.searchAccessLog as SearchAccessLog | undefined)?.copy;
    if (copy) {
      recordUserResponse(copy, performance.now() - startedAt);
    }
  });
  next();
});
app.use(morgan(formatAsJson, { stream: loggerStream }))

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const addRawBody = (req: any, res: any, buf: any, encoding: any) => {
    req.rawBody = buf.toString();
}

app.use((req: ExRequest, res: ExResponse, next: NextFunction) => {
    express.json({
        verify: addRawBody,
    })(req, res, (err) => {
        if (err) {
            res.status(400).send('error - bad JSON formating');
            return;
        }
        next();
    });
});
app.use(express.urlencoded({ extended: false }));
RegisterRoutes(app);
app.use(`${process.env.BACKEND_PROXY_PATH}/docs`, documentation);
app.use((_req, res: ExResponse) => res.status(404).send({message: 'Route not found'}));
app.use((
  err: unknown,
  req: ExRequest,
  res: ExResponse,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express requires four parameters for error middleware.
  _next: NextFunction
): any => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const path = routeTemplate(req);
  if (err instanceof ValidateError) {
    const details = validationDetails(err.fields);
    log({code: 'VALIDATION_FAILED', path, details});
    return res.status(422).json({message: 'Validation Failed', code: 'VALIDATION_FAILED', details});
  }
  if (err instanceof JsonWebTokenError) {
    log({code: 'AUTHENTICATION_FAILED', path});
    const message = authMessages.get(err.message)
      ?? (anonymousUsageExpired.test(err.message) ? err.message : 'Authentication failed');
    return res.status(422).json({message});
  }
  log({code: 'INTERNAL_SERVER_ERROR', path});
  return res.status(500).json({message: 'Internal Server Error', code: 'INTERNAL_SERVER_ERROR'});
});
