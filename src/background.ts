import { log, type LogFields } from './log.js';

/**
 * The only way to start work without awaiting it. This process exits on an unhandled
 * rejection, so one lost Discord post or failed lookup would restart the tracker for
 * everyone. Here a failure becomes one error line: "<what> failed: <reason>".
 */
export function runInBackground(what: string, work: () => Promise<unknown>, fields: LogFields = {}): void {
  void (async () => {
    try {
      await work();
    } catch (err) {
      log.error(`${what} failed`, { ...fields, error: String(err) });
    }
  })();
}
