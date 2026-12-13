import express, {
  Response as ExResponse,
  Request as ExRequest,
  NextFunction,
} from "express";
import { ValidateError } from 'tsoa';
import { JsonWebTokenError } from 'jsonwebtoken';
import morgan from 'morgan';
import { RegisterRoutes } from './routes/routes';
import loggerStream from './logger';
import type { SearchAccessLog } from './searchAccessLog';
import crypto from 'crypto';
// import { router as bulk } from './controllers/bulk';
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

morgan.token('fwd-addr', (req: any) => {
  return req.headers['x-forwarded-for']
})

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

const formatAsJson = (tokens: any, req: any, res: any) => {
  const searchAccessLog: SearchAccessLog | undefined = res.locals.searchAccessLog;
  // Includes engine calls completed before the response finished or the client disconnected.
  const engineTimeMs = searchAccessLog?.engineTimeMs;
  return JSON.stringify({
    backend: {
      'remote-address': tokens['remote-addr'](req, res),
      'forwarded-address': tokens['fwd-addr'](req, res),
      'remote-user': tokens['remote-user'](req, res),
      'server-date': tokens.date(req, res, 'iso'),
      'user':req.user && req.user.user && crypto.createHash('sha256').update(req.user.user).digest('hex').substring(0, 16),
      'maildomain':req.user && req.user.user && req.user.user.replace(/.*@/,''),
      'response-time': +tokens['response-time'](req, res, 'iso'),
      method: tokens.method(req, res),
      url: tokens.url(req, res),
      'http-version': tokens['http-version'](req, res),
      'status-code': +tokens.status(req, res),
      'content-length': +tokens.res(req, res, 'content-length'),
      referrer: tokens.referrer(req, res),
      'user-agent': tokens['user-agent'](req, res),
      'job': parseJobHeader(res),
      'query-shape': searchAccessLog?.queryShape,
      'engine': searchAccessLog?.engine,
      'engine-time-ms': engineTimeMs === undefined ? undefined : Math.round(engineTimeMs * 10) / 10,
      'hits': searchAccessLog?.hits ?? undefined,
      'page': searchAccessLog?.page,
      'size': searchAccessLog?.size
    },
  })
}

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
app.use((_req, res: ExResponse, next: NextFunction) => {
  if (_req.path.includes(`${process.env.BACKEND_PROXY_PATH}/docs`)) {
    next();
  } else {
    res.status(404).send({
      message: "Route not found",
    });
  }
});
app.use((
  err: unknown,
  req: ExRequest,
  res: ExResponse,
  next: NextFunction
): any => {
  if (err instanceof ValidateError) {
    log({
        error: "Validation Failed",
        path: req.path,
        details: err?.fields,
    });
    return res.status(422).json({
      message: "Validation Failed",
      details: err?.fields,
    });
  }
  if (err instanceof JsonWebTokenError) {
    log({
        error: err.name,
        path: req.path,
    });
    return res.status(422).json({
      message: err.message
    });
  }
  if (err instanceof Error) {
    log({
      ...err.stack && {error: err.stack}
    });
    return res.status(500).json({
      message: {
        ...err.message && {error: err.message},
        ...err.stack && {stacktrace: err.stack}
      }
    });
  }
  next();
});

// app.use(`${process.env.BACKEND_PROXY_PATH}/search`, bulk);
app.use(`${process.env.BACKEND_PROXY_PATH}/docs`, documentation);
