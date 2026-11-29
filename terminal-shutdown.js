export function createLiveStop(send) {
  let pending;
  function request() {
    pending ??= send().finally(() => { pending = undefined; });
    return pending;
  }
  return {
    request,
    get pending() { return pending; },
    waitForExit(needsStop) { return pending ?? (needsStop ? request() : undefined); },
  };
}
