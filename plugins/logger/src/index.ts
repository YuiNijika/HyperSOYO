import type { HyperPlugin, LogContext, Logger, PluginContext } from '@hypersoyo/contracts';
import { ServiceScope } from '@hypersoyo/contracts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /password|secret|token|credential/i;

export interface LogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly plugin: string;
  readonly message: string;
  readonly context: LogContext;
}

export class LoggerService {
  private readonly entries: LogEntry[] = [];

  public constructor(
    private readonly root: Logger,
    private readonly level: LogLevel = 'info',
    private readonly maxHistory = 500,
  ) {}

  public forPlugin(plugin: string, bindings: LogContext = {}): Logger {
    return new RecordingLogger(this, plugin, bindings);
  }

  public history(plugin?: string, limit = 100): readonly LogEntry[] {
    const safeLimit = Math.max(0, Math.min(Math.trunc(limit), this.maxHistory));
    if (safeLimit === 0) {
      return [];
    }
    return this.entries
      .filter((entry) => plugin === undefined || entry.plugin === plugin)
      .slice(-safeLimit)
      .map((entry) => ({ ...entry, context: { ...entry.context } }));
  }

  public write(
    level: LogLevel,
    plugin: string,
    message: string,
    context: LogContext,
  ): void {
    if (LEVELS[level] < LEVELS[this.level]) {
      return;
    }
    const sanitized = sanitize(context);
    this.root[level](message, { ...sanitized, plugin });
    this.entries.push({
      timestamp: new Date().toISOString(),
      level,
      plugin,
      message,
      context: sanitized,
    });
    if (this.entries.length > this.maxHistory) {
      this.entries.splice(0, this.entries.length - this.maxHistory);
    }
  }
}

class RecordingLogger implements Logger {
  public constructor(
    private readonly service: LoggerService,
    private readonly plugin: string,
    private readonly bindings: LogContext,
  ) {}

  public debug(message: string, context: LogContext = {}): void {
    this.write('debug', message, context);
  }

  public info(message: string, context: LogContext = {}): void {
    this.write('info', message, context);
  }

  public warn(message: string, context: LogContext = {}): void {
    this.write('warn', message, context);
  }

  public error(message: string, context: LogContext = {}): void {
    this.write('error', message, context);
  }

  public child(context: LogContext): Logger {
    return new RecordingLogger(this.service, this.plugin, { ...this.bindings, ...context });
  }

  private write(level: LogLevel, message: string, context: LogContext): void {
    this.service.write(level, this.plugin, message, { ...this.bindings, ...context });
  }
}

function sanitize(context: LogContext): LogContext {
  return redactRecord(context, 0);
}

function redactRecord(record: Readonly<Record<string, unknown>>, depth: number): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => {
    if (SECRET_KEY.test(key)) return [key, '[redacted]'];
    if (depth >= 8) return [key, '[max-depth]'];
    return [key, redactValue(value, depth + 1)];
  }));
}

function redactValue(value: unknown, depth: number): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => isObjectRecord(item) ? redactRecord(item, depth) : Array.isArray(item) ? redactValue(item, depth + 1) : item);
  }
  return isObjectRecord(value) ? redactRecord(value, depth) : value;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export default class LoggerPlugin implements HyperPlugin {
  private service?: LoggerService;

  public get publicApi(): LoggerService | undefined {
    return this.service;
  }

  public async register(context: PluginContext): Promise<void> {
    const configuredLevel = context.config['level'];
    const level: LogLevel =
      configuredLevel === 'debug' || configuredLevel === 'info' ||
      configuredLevel === 'warn' || configuredLevel === 'error'
        ? configuredLevel
        : 'info';
    const configuredHistory = context.config['maxHistory'];
    const maxHistory = typeof configuredHistory === 'number' && Number.isInteger(configuredHistory)
      ? Math.max(1, Math.min(configuredHistory, 10_000))
      : 500;
    const service = new LoggerService(context.logger, level, maxHistory);
    this.service = service;
    context.services.provide('logger.service', service, { scope: ServiceScope.SINGLETON });
  }
}
