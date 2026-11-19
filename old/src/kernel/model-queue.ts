import { setTimeout as delay } from "node:timers/promises";

/** FIFO admission shared by every model call in one service. */
export class ModelQueue {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32)
      throw new Error("Invalid model request concurrency");
  }

  status() {
    return { limit: this.limit, active: this.active, waiting: this.waiting.length };
  }

  async run<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      signal.throwIfAborted();
      return await call();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const admit = () => {
        signal.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        const index = this.waiting.indexOf(admit);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(signal.reason);
      };
      this.waiting.push(admit);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}


/** The window counts actual outbound attempts, including retries. */
export class ModelRateWindow {
  private readonly queue = new ModelQueue(1);
  private readonly attempts: number[] = [];

  constructor(private readonly limit: number, private readonly windowMs = 60000) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000 ||
        !Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > 60000)
      throw new Error("Invalid model request rate window");
  }

  private expire(now: number) {
    while (this.attempts.length && now - this.attempts[0] >= this.windowMs)
      this.attempts.shift();
  }

  status() {
    const now = performance.now();
    this.expire(now);
    const remaining = this.limit - this.attempts.length;
    return {
      windowMs: this.windowMs,
      limit: this.limit,
      remaining,
      nextSlotInMs: remaining ? 0 : Math.ceil(this.windowMs - (now - this.attempts[0])),
    };
  }

  admit(signal: AbortSignal) {
    return this.queue.run(signal, async () => {
      for (;;) {
        signal.throwIfAborted();
        const now = performance.now();
        this.expire(now);
        if (this.attempts.length < this.limit) {
          this.attempts.push(now);
          return;
        }
        await delay(Math.ceil(this.windowMs - (now - this.attempts[0])), undefined, { signal });
      }
    });
  }
}
