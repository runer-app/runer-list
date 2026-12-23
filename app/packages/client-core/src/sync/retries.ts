/**
 * Things to try again, each after a wait of its own that doubles up to a
 * maximum. Those due at about the same time are handed to `go` together.
 */
export class Retries<T> {
  private readonly failures = new Map<T, number>();
  private readonly due = new Map<T, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly wait: { firstMs: number; maxMs: number },
    private readonly go: (ready: T[]) => void,
  ) {}

  /** How often it has failed since it last worked. */
  tries(x: T): number {
    return this.failures.get(x) ?? 0;
  }

  /** Its next try is still to come. */
  waiting(x: T): boolean {
    return this.due.has(x);
  }

  /** It failed: again after its next wait. Failures while it waits belong to the same try. */
  failed(x: T): void {
    if (this.due.has(x)) return;
    const n = this.tries(x);
    this.failures.set(x, n + 1);
    this.due.set(x, Date.now() + Math.min(this.wait.maxMs, this.wait.firstMs * 2 ** n));
    this.arm();
  }

  /** It worked, or is gone. */
  done(x: T): void {
    this.failures.delete(x);
    this.due.delete(x);
  }

  /** It is being tried right now for another reason; the waits keep growing if it fails. */
  trying(x: T): void {
    this.due.delete(x);
  }

  /** Everything that failed is due at once, e.g. on a new connection. */
  now(): void {
    for (const x of this.failures.keys()) this.due.set(x, 0);
    this.arm();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (this.due.size === 0) return;
    // Up to a quarter of the first wait late, so devices that failed together don't all come back together.
    const at = Math.min(...this.due.values()) + (Math.random() * this.wait.firstMs) / 4;
    this.timer = setTimeout(
      () => {
        const soon = Date.now() + this.wait.firstMs / 4;
        const ready = [...this.due].filter(([, t]) => t <= soon).map(([x]) => x);
        for (const x of ready) this.due.delete(x);
        this.arm();
        if (ready.length > 0) this.go(ready);
      },
      Math.max(0, at - Date.now()),
    );
  }
}
