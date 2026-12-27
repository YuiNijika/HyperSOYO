import type { LogContext, Logger } from '@hypersoyo/contracts';
import { pino, type Logger as PinoLogger } from 'pino';

export class PinoLoggerAdapter implements Logger {
  public constructor(private readonly logger: PinoLogger) {}

  public debug(message: string, context?: LogContext): void {
    this.write('debug', message, context);
  }

  public info(message: string, context?: LogContext): void {
    this.write('info', message, context);
  }

  public warn(message: string, context?: LogContext): void {
    this.write('warn', message, context);
  }

  public error(message: string, context?: LogContext): void {
    this.write('error', message, context);
  }

  public child(context: LogContext): Logger {
    return new PinoLoggerAdapter(this.logger.child(context));
  }

  private write(level: 'debug' | 'info' | 'warn' | 'error', message: string, context?: LogContext): void {
    if (context === undefined) {
      this.logger[level](message);
      return;
    }
    this.logger[level](context, message);
  }
}

export function createDefaultLogger(): Logger {
  return new PinoLoggerAdapter(
    pino({
      base: null,
      timestamp: pino.stdTimeFunctions.isoTime,
    }),
  );
}
