/**
 * One global progress controller for the whole app, so only a single progress bar is ever shown.
 *
 * It tracks two things:
 *  - in-flight API requests (indeterminate) — a thin trickling bar while data loads or a page changes;
 *  - named long-running tasks with real, optionally determinate status (e.g. "Transcribing part 3 of
 *    12", or an upload percentage).
 *
 * A determinate task always wins over the indeterminate request trickle, so the one bar shows the
 * most meaningful thing at any moment. Components read it with useSyncExternalStore via `progress`.
 */
type Task = { id: number; label: string; done: number; total: number | null };

let reqs = 0;
let seq = 0;
const tasks: Task[] = [];
const subs = new Set<() => void>();

function compute() {
  const task = tasks[tasks.length - 1] ?? null; // the most recently started active task
  const pct = task && task.total ? Math.max(0, Math.min(100, Math.round((task.done / task.total) * 100))) : null;
  return { active: reqs > 0 || tasks.length > 0, label: task?.label ?? null, pct, determinate: pct != null };
}
export type ProgressState = ReturnType<typeof compute>;

let state: ProgressState = compute();
function notify() {
  state = compute();
  for (const fn of [...subs]) fn();
}

export interface TaskHandle {
  update(done: number, label?: string): void;
  label(label: string): void;
  end(): void;
}

export const progress = {
  subscribe(fn: () => void) {
    subs.add(fn);
    return () => void subs.delete(fn);
  },
  get(): ProgressState {
    return state;
  },
  /** An API request started / finished (balanced in a finally). Many concurrent requests show one bar. */
  reqStart() {
    reqs++;
    notify();
  },
  reqEnd() {
    reqs = Math.max(0, reqs - 1);
    notify();
  },
  /** Begin a named long task. Pass `total` for a determinate bar (e.g. number of parts). */
  task(label: string, total?: number): TaskHandle {
    const id = ++seq;
    tasks.push({ id, label, done: 0, total: total ?? null });
    notify();
    const find = () => tasks.find((t) => t.id === id);
    return {
      update(done, label) {
        const t = find();
        if (t) {
          t.done = done;
          if (label) t.label = label;
          notify();
        }
      },
      label(label) {
        const t = find();
        if (t) {
          t.label = label;
          notify();
        }
      },
      end() {
        const i = tasks.findIndex((t) => t.id === id);
        if (i >= 0) {
          tasks.splice(i, 1);
          notify();
        }
      },
    };
  },
};
