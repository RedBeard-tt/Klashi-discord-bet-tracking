const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: LogLevel): void {
  threshold = LEVELS[level];
}

/** `user` and `error` are copied into the message text. A field cannot be called `msg`. */
export type LogFields = Record<string, unknown> & { user?: string; error?: unknown; msg?: never };

/**
 * The Railway phone view shows only `msg` until a line is expanded, so the text itself
 * has to say whose account it is and what went wrong. Callers pass the fields.
 */
function messageText(msg: string, { user, error }: LogFields): string {
  const who = user === undefined ? '' : `${user}: `;
  const why = error === undefined ? '' : `: ${String(error).slice(0, 300)}`;
  return `${who}${msg}${why}`;
}

function emit(level: LogLevel, msg: string, extra: LogFields = {}): void {
  if (LEVELS[level] < threshold) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    msg: messageText(msg, extra),
    ...extra,
  };
  const out = JSON.stringify(line);
  if (level === 'error') console.error(out);
  else if (level === 'warn') console.warn(out);
  else console.log(out);
}

export const log = {
  debug: (msg: string, extra?: LogFields) => emit('debug', msg, extra),
  info: (msg: string, extra?: LogFields) => emit('info', msg, extra),
  warn: (msg: string, extra?: LogFields) => emit('warn', msg, extra),
  error: (msg: string, extra?: LogFields) => emit('error', msg, extra),
};

export type Log = typeof log;

/** A log for code that belongs to one account, so no line can leave the name out. */
export function userLog(user: string): Log {
  return {
    debug: (msg, extra) => log.debug(msg, { user, ...extra }),
    info: (msg, extra) => log.info(msg, { user, ...extra }),
    warn: (msg, extra) => log.warn(msg, { user, ...extra }),
    error: (msg, extra) => log.error(msg, { user, ...extra }),
  };
}
