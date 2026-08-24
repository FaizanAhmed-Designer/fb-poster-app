// Global single-flight lock. Guarantees a critical section runs one-at-a-time
// across the whole process, so two video uploads can never run concurrently
// (which would burst the account). Reusable and unit-testable.
function createSingleFlight() {
  let busy = false;
  return {
    isBusy: () => busy,
    async run(fn) {
      if (busy) {
        const err = new Error('Another post is already in progress — please wait a moment.');
        err.busy = true;
        throw err;
      }
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    },
  };
}

module.exports = { createSingleFlight };
