/**
 * Runs `run` with the date stopped at the current instant; timers keep running.
 *
 * Attempt budgets are counted in windows cut at fixed times of day, so a test that spends one attempt by attempt fails
 * when a cut falls between two of them.
 */
export async function withFixedDate(run: () => Promise<void>): Promise<void> {
  jest.useFakeTimers({
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}
