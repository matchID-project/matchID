import { createLogger, format, transports, Logger } from 'winston';
import { isReadonlyCopy } from './backendMode';
const { printf } = format

// In readonly_copy mode the default level is `error` so only technical
// startup/health/engine errors explicitly routed there are kept (no
// per-request access log, see server.ts). Messages routed through write()
// stay at info level and are dropped at the copy's error level — including
// user-caused validation failures, which must never reach stdout on B.
// An explicit BACKEND_LOG_LEVEL always wins. Public mode is unchanged.
const level = process.env.BACKEND_LOG_LEVEL
  ? process.env.BACKEND_LOG_LEVEL
  : isReadonlyCopy()
    ? 'error'
    : process.env.NODE_ENV === 'production' ? 'info' : 'verbose'

const options = {
  console: {
    level,
    json: false,
    colorize: true,
  },
}
const simplestFormat = printf(({ message }: any) => message)

const simplestLogger: Logger = createLogger({
  format: simplestFormat,
  transports: [new transports.Console(options.console)],
  exitOnError: false,
})

const stripTrailingNewline = (message: string): string =>
  message.lastIndexOf('\n') > -1
    ? message.substring(0, message.lastIndexOf('\n'))
    : message;

class LoggerStream {
  write(message: string) {
    simplestLogger.info(stripTrailingNewline(message));
  }

  // Explicit error routing for technical failures (engine 503/504, health
  // checks). Never use for user-caused errors carrying request values.
  error(message: string) {
    simplestLogger.error(stripTrailingNewline(message));
  }
}

export = new LoggerStream();
