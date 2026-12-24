interface Flight<V> {
  controller: AbortController;
  result: Promise<V>;
  waiters: number;
}

// Each caller can leave independently. A new caller must never join a
// cancelled flight, even if the underlying I/O is slow to acknowledge it.
export class SingleFlight<K, V> {
  private readonly flights = new Map<K, Flight<V>>();

  has(key: K) { return this.flights.has(key); }
  get size() { return this.flights.size; }

  async run(key: K, signal: AbortSignal, start?: (signal: AbortSignal) => Promise<V>): Promise<V> {
    signal.throwIfAborted();
    let flight = this.flights.get(key);
    if (!flight) {
      if (!start) throw new Error('No pending request.');
      const controller = new AbortController();
      const result = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return start(controller.signal);
      }).finally(() => {
        if (this.flights.get(key) === flight) this.flights.delete(key);
      });
      flight = { controller, result, waiters: 0 };
      this.flights.set(key, flight);
    }
    const active = flight;
    active.waiters++;
    return new Promise<V>((resolve, reject) => {
      const cancel = () => {
        if (--active.waiters === 0 && this.flights.get(key) === active) {
          this.flights.delete(key);
          active.controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      void active.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }
}
