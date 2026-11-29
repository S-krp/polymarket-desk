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

export function terminalInputGuard() {
  let pasting = false;
  const isPasteMarker = key => key?.name === 'paste-start' || key?.name === 'paste-end';
  const isPaste = key => {
    if (isPasteMarker(key)) pasting = key.name === 'paste-start';
    return pasting || isPasteMarker(key);
  };
  return {
    isPaste,
    orderAnswer(key, elapsed) {
      if (isPaste(key) || elapsed < 300) return undefined;
      return key?.name === 'y' && !key.ctrl && !key.meta;
    },
  };
}
