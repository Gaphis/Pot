type Release = () => void | Promise<void>;

// Register immediately after acquisition. Partial startup, repeated shutdown
// and normal exit all release resources in the same order.
export class CleanupStack {
  private readonly callbacks: Release[] = [];
  private closing?: Promise<void>;

  defer(release: Release) {
    if (this.closing) throw new Error('Runtime already closing.');
    this.callbacks.push(release);
  }

  close() {
    return this.closing ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      for (const release of this.callbacks.splice(0).reverse()) {
        try { await release(); }
        catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Runtime cleanup failed.');
    });
  }
}
