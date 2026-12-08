const ACTIVATION_TIMEOUT_MS = 10000;

export async function waitForWorker(signal) {
  if (!signal) return navigator.serviceWorker.ready;
  signal.throwIfAborted();
  let abort;
  try {
    await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
    })]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

export async function requestActivation(worker, version, operationId, replacement = false) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const deadline = Date.now() + ACTIVATION_TIMEOUT_MS;
    const timeout = setTimeout(() => { channel.port1.close(); resolve(null); }, ACTIVATION_TIMEOUT_MS);
    channel.port1.onmessage = event => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(event.data?.ok === true);
    };
    try {
      worker.postMessage({type:"activate", version, operationId, deadline, replacement}, [channel.port2]);
    } catch (error) {
      clearTimeout(timeout);
      channel.port1.close();
      channel.port2.close();
      reject(error);
    }
  });
}
