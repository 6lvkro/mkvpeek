import { linkedSignal, onAbort, stopIfAborted, untilAborted } from "./abort.ts";

export type Job<R> = { run: () => Promise<R> } | { answer: R };

type Supply<R> = (signal: AbortSignal) => AsyncIterable<Job<R>>;

type Gathered<T extends readonly Task[]> = {
  [K in keyof T]: Awaited<ReturnType<T[K]>>;
};

type Task = () => Promise<unknown>;

/**
 * Takes from the supply no more than `ahead` jobs past the one due next,
 * and stops the supply and the lanes once `last` is true for an answer or a job throws.
 */
export async function* inOrder<R>(
  jobs: Supply<R>,
  concurrency: number,
  ahead: number,
  signal: AbortSignal,
  last: (answer: R) => boolean,
  answered: (answer: R) => void,
): AsyncGenerator<R> {
  const ended = linkedSignal(signal);
  const outcomes = new Map<number, Outcome<R>>();
  let handed = 0;
  let parked: Array<() => void> = [];
  const wake = () => {
    for (const resolve of parked) resolve();
    parked = [];
  };
  const park = () =>
    new Promise<void>((resolve) => {
      parked.push(resolve);
    });
  const queue = new HaltableQueue<Queued<R>>(wake);
  const admitted = async (index: number) => {
    while (!queue.halted && index - handed >= ahead) {
      await park();
      stopIfAborted(ended.signal);
    }
    return !queue.halted;
  };
  const settle = (index: number, outcome: Outcome<R>) => {
    stopIfAborted(ended.signal);
    wake();
    outcomes.set(index, outcome);
    if (!("answer" in outcome)) return false;
    answered(outcome.answer);
    return !last(outcome.answer);
  };
  const runAndSettle = async ({ index, run }: Queued<R>) => {
    const outcome = await run().then(
      (answer): Outcome<R> => ({ answer }),
      (failed: unknown): Outcome<R> => ({ failed }),
    );
    return settle(index, outcome);
  };
  const feed = async () => {
    const supplied = jobs(ended.signal)[Symbol.asyncIterator]();
    let index = 0;
    try {
      for (; await admitted(index); index += 1) {
        const next = await supplied.next();
        if (next.done === true) return;
        const job = next.value;
        if ("answer" in job) {
          const { answer } = job;
          if (!settle(index, { answer })) return;
          continue;
        }
        const queued = { index, run: job.run };
        if (concurrency > 0) {
          queue.push(queued);
        } else if (!(await runAndSettle(queued))) {
          return;
        }
      }
    } catch (failed) {
      settle(index, { failed });
    } finally {
      queue.close();
      wake();
      await supplied.return?.();
    }
  };
  const feeding = feed();
  const draining = queue.drain(concurrency, runAndSettle, ended.signal);
  const joined = joinOrAbort([feeding, draining], ended.signal);
  let finished = false;
  const done = () => {
    finished = true;
    wake();
  };
  const settled = joined.then(done, done);
  try {
    for (;;) {
      const outcome = outcomes.get(handed);
      if (outcome !== undefined) {
        if (!("answer" in outcome)) throw outcome.failed;
        outcomes.delete(handed);
        handed += 1;
        wake();
        yield outcome.answer;
        continue;
      }
      if (finished) break;
      await park();
    }
    await joined;
  } finally {
    ended.abort();
    await settled;
  }
}

/** A heterogeneous batch, each slot answering in its own type. */
export async function gathered<T extends readonly Task[]>(
  tasks: T,
  concurrency: number,
  signal?: AbortSignal,
): Promise<Gathered<T>> {
  const run = (task: Task) => task();
  const out = await inParallel(tasks, concurrency, run, signal);
  return out as Gathered<T>;
}

export async function inParallel<T, R>(
  items: readonly T[],
  concurrency: number,
  each: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const take = (): Promise<[T, number] | null> => {
    const index = next;
    next += 1;
    return Promise.resolve(index >= items.length ? null : [items[index] as T, index]);
  };
  const halt = () => {};
  const store = async ([item, index]: [T, number]) => {
    out[index] = await each(item);
    return true;
  };
  await runWorkers(take, halt, Math.min(concurrency, items.length), store, signal);
  return out;
}

/** Answers whether to go on; false stops every lane. */
type Each<T> = (item: T) => Promise<boolean>;

type Outcome<R> = { answer: R } | { failed: unknown };

interface Queued<R> {
  index: number;
  run: () => Promise<R>;
}

class HaltableQueue<T> {
  #items: T[] = [];
  #closed = false;
  #halted = false;
  #parked: Array<() => void> = [];
  readonly #onHalt: () => void;

  constructor(onHalt: () => void) {
    this.#onHalt = onHalt;
  }

  get halted(): boolean {
    return this.#halted;
  }

  push(item: T): void {
    this.#items.push(item);
    this.#parked.shift()?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake();
  }

  /** Wakes no lane that waits, so whoever closes a halted queue wakes them with close. */
  halt(): void {
    this.#halted = true;
    this.#onHalt();
  }

  async drain(concurrency: number, each: Each<T>, signal?: AbortSignal): Promise<void> {
    const take = () => this.#take();
    const halt = () => this.halt();
    await runWorkers(take, halt, concurrency, each, signal);
  }

  async #take(): Promise<T | null> {
    while (!this.#halted) {
      if (this.#items.length > 0) return this.#items.shift() as T;
      if (this.#closed) return null;
      await new Promise<void>((resolve) => {
        this.#parked.push(resolve);
      });
    }
    return null;
  }

  #wake(): void {
    for (const wake of this.#parked.splice(0)) wake();
  }
}

async function runWorkers<T>(
  take: () => Promise<T | null>,
  halt: () => void,
  concurrency: number,
  each: Each<T>,
  signal: AbortSignal | undefined,
): Promise<void> {
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    halt();
  };
  const unhook = onAbort(signal, stop);
  const worker = async (): Promise<void> => {
    while (!stopped) {
      const item = await take();
      if (item === null) return;
      try {
        if (!(await each(item))) {
          stop();
          return;
        }
      } catch (error) {
        stop();
        throw error;
      }
    }
  };
  try {
    const lanes = Array.from({ length: concurrency }, worker);
    await joinOrAbort(lanes, signal);
  } finally {
    unhook();
  }
}

async function joinOrAbort(
  lanes: ReadonlyArray<Promise<unknown>>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const join = Promise.allSettled(lanes);
  for (const one of await untilAborted(join, signal)) {
    if (one.status === "rejected") throw one.reason as Error;
  }
}
