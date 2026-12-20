/**
 * A09: the poll that runs while the live event stream is down. A tick starts a recovery load only
 * when no load is outstanding: neither its own previous probe nor any other sessions request (a
 * user refresh, a session switch). Each load cancels the request before it, so starting one every
 * tick would cancel a slow but working API forever; skipping lets that load finish instead.
 * Returns a function that stops the poll.
 */
export function startRecoveryProbe(
  load: () => Promise<unknown>,
  opts: { intervalMs: number; isBusy?: () => boolean }
): () => void {
  let outstanding = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || outstanding || opts.isBusy?.()) return;
    outstanding = true;
    void Promise.resolve()
      .then(load)
      .catch(() => {
        // the load reports its own failure on screen; the next tick tries again
      })
      .finally(() => {
        outstanding = false;
      });
  }, opts.intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
