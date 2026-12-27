// Discrete-event clock. Concurrent tasks overlap as in real time, but `drive`
// moves to the next timer only when every other task is waiting.
export function clock(start = 0) {
  let t = start;
  const timers = [];
  const until = (time) =>
    new Promise((resolve) => timers.push({ time: Math.max(time, t), resolve }));
  return {
    now: () => t,
    until,
    sleep: (duration) => until(t + duration),
    async drive(task) {
      let done = false;
      const end = () => {
        done = true;
      };
      const promise = Promise.resolve(task);
      promise.then(end, end);
      while (true) {
        await new Promise(setImmediate);
        if (done) return promise;
        if (!timers.length) throw Error('deadlock');
        const next = timers.reduce((a, b) => (b.time < a.time ? b : a));
        timers.splice(timers.indexOf(next), 1);
        t = next.time;
        next.resolve();
      }
    },
  };
}
