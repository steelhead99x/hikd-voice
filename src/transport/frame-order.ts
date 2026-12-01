/** Reorder a short gap without holding subsequent speech indefinitely. */
export class FrameOrder<T> {
  readonly stats = { received: 0, reordered: 0, missing: 0, late: 0 };
  #pending = new Map<number, T>();
  #timer?: ReturnType<typeof setTimeout>;
  #closed = false;

  constructor(
    private next: number,
    private readonly waitMs: number,
    private readonly deliver: (frame: T) => void,
    private readonly limit = 32,
  ) {}

  push(sequence: number, frame: T): void {
    if (this.#closed) return;
    this.stats.received++;
    if (sequence < this.next || this.#pending.has(sequence)) {
      this.stats.late++;
      return;
    }
    if (sequence === this.next && this.#pending.size) this.stats.reordered++;
    this.#pending.set(sequence, frame);
    this.#drain();
    if (this.#pending.size >= this.limit) this.#skipGap();
  }

  #drain(): void {
    while (!this.#closed && this.#pending.has(this.next)) {
      const frame = this.#pending.get(this.next)!;
      this.#pending.delete(this.next++);
      this.deliver(frame);
    }
    if (!this.#pending.size) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    } else {
      this.#timer ??= setTimeout(() => this.#skipGap(), this.waitMs).unref();
    }
  }

  #skipGap(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#pending.size) return;
    const first = Math.min(...this.#pending.keys());
    this.stats.missing += first - this.next;
    this.next = first;
    this.#drain();
  }

  finish(): void {
    while (this.#pending.size) this.#skipGap();
    this.close();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#pending.clear();
  }
}
