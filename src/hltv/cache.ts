export class TtlCache<T> {
  private store = new Map<string, { expires: number; value: T }>();
  private inflight = new Map<string, Promise<T>>();

  constructor(private ttlMs = Number.POSITIVE_INFINITY, private clock: () => number = () => Date.now()) {}

  public get(key: string): T | undefined {
    const hit = this.store.get(key);
    if (hit && hit.expires > this.clock()) {
      return hit.value;
    }
    return undefined;
  }

  public set(key: string, value: T): void {
    this.store.set(key, { expires: this.clock() + this.ttlMs, value });
  }

  public async wrap(key: string, loader: () => Promise<T>, cacheIf?: (value: T) => boolean): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const pending = this.inflight.get(key);
    if (pending) {
      return pending;
    }
    const flight = Promise.resolve().then(loader)
      .then((value) => {
        if (this.inflight.get(key) === flight && (!cacheIf || cacheIf(value))) {
          this.set(key, value);
        }
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === flight) {
          this.inflight.delete(key);
        }
      });
    this.inflight.set(key, flight);
    return flight;
  }

  public delete(key: string): void {
    this.store.delete(key);
    this.inflight.delete(key);
  }

  public clear(): void {
    this.store.clear();
    this.inflight.clear();
  }
}
