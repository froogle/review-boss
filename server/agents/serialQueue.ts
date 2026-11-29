// Runs async steps one at a time, in call order. A step's failure goes to its caller; the next
// step still runs.
type SerialQueue = <T>(step: () => Promise<T>) => Promise<T>;

export function serialQueue(): SerialQueue {
  let last: Promise<unknown> = Promise.resolve();
  return (step) => {
    const next = last.then(step);
    last = next.catch(() => {
      // Reported to the step's caller through `next`.
    });
    return next;
  };
}
