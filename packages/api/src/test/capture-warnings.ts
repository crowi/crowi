import type { LogData } from 'src/util/logger';
import * as loggerModule from 'src/util/logger';

/** Collects what is logged as a warning; the suite's own log level drops it before the sink. */
export function captureWarnings(): { message: string; data?: LogData }[] {
  const warnings: { message: string; data?: LogData }[] = [];
  const { createLogger } = loggerModule;
  jest.spyOn(loggerModule, 'createLogger').mockImplementation((namespace) => ({
    ...createLogger(namespace),
    warn: (message, data) => {
      warnings.push({ message, data });
    },
  }));
  return warnings;
}
