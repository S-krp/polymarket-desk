export function terminalStatePoll(read, apply, onError) {
  let generation = 0;
  return async function refresh() {
    const request = ++generation;
    try {
      const state = await read();
      if (request === generation) apply(state);
    } catch (error) {
      if (request === generation) onError(error);
    }
  };
}
