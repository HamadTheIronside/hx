/** Host lifetime for explicitly tracked operator work. Operations decide which phases honor cancellation. */
export function operatorLifecycle(hostSignal: AbortSignal) {
  const stop = new AbortController();
  const signal = AbortSignal.any([hostSignal, stop.signal]);
  const pending = new Set<Promise<unknown>>();

  return {
    async run<T>(unavailable: () => Error, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (signal.aborted) throw unavailable();
      // Register before invoking work so even synchronous setup is covered by shutdown.
      const operation = Promise.resolve().then(() => work(signal));
      pending.add(operation);
      try { return await operation; }
      finally { pending.delete(operation); }
    },
    async shutdown() {
      stop.abort();
      await Promise.allSettled(pending);
    },
  };
}
