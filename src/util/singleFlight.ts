/**
 * Single-flight gate: concurrent callers share ONE run of the task instead of
 * each starting their own (e.g. every image request racing to launch the
 * parked browser and open its own page). Nothing is cached — once the run
 * settles the gate is open again, and a failed run is not remembered, so the
 * next caller retries.
 */
export class SingleFlight<T> {
  private pending: Promise<T> | null = null;

  public run(task: () => Promise<T>): Promise<T> {
    if (!this.pending) {
      // Promise.resolve().then(task): a task that throws synchronously is
      // reported as a rejection like an async one instead of escaping the gate.
      this.pending = Promise.resolve()
        .then(task)
        .finally(() => {
          this.pending = null;
        });
    }
    return this.pending;
  }
}
