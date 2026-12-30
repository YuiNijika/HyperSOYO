import type { Logger, LogContext } from '@hypersoyo/contracts';

/** Matches sensitive field names across host-injected loggers. */
const SECRET_KEY = /password|passwd|pwd|secret|token|credential|apikey|api_key|private_key/i;
const MAX_DEPTH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (depth > MAX_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    return value.map((item) => redactValue(item, depth + 1, seen));
  }
  if (isRecord(value)) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
      key,
      SECRET_KEY.test(key) ? '[redacted]' : redactValue(nested, depth + 1, seen),
    ]));
  }
  return value;
}

function sanitize(context?: LogContext): LogContext | undefined {
  if (context === undefined) return undefined;
  return redactValue(context, 0, new WeakSet<object>()) as LogContext;
}

/** Wraps a host logger so plugin log contexts never leak secrets even without LoggerPlugin. */
export class RedactedLogger implements Logger {
  public constructor(private readonly root: Logger) {}

  public debug(message: string, context?: LogContext): void {
    this.root.debug(message, sanitize(context));
  }

  public info(message: string, context?: LogContext): void {
    this.root.info(message, sanitize(context));
  }

  public warn(message: string, context?: LogContext): void {
    this.root.warn(message, sanitize(context));
  }

  public error(message: string, context?: LogContext): void {
    this.root.error(message, sanitize(context));
  }

  public child(context: LogContext): Logger {
    return new RedactedLogger(this.root.child(sanitize(context) ?? {}));
  }
}
