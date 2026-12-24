// Bind one stable contract to named implementations. A missing selection
// disables that capability rather than sending data to a different provider.
export class Providers<T> {
  private readonly factories = new Map<string, () => T | undefined>();

  register(id: string, create: () => T | undefined) {
    if (!id || this.factories.has(id)) throw new Error('Duplicate or empty provider ID.');
    this.factories.set(id, create);
    return this;
  }

  has(id:string) { return this.factories.has(id); }
  ids() { return [...this.factories.keys()]; }
  resolve(id: string) { return this.factories.get(id)?.(); }
}
