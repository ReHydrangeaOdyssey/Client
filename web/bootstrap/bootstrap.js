const status = document.querySelector("#boot-status");
const retry = document.querySelector("#boot-retry");
const BOOTSTRAP_PROTOCOL = 1;
const STARTUP_UPDATE_CHECK_TIMEOUT_MS = 2500;

function requestState(worker) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => finish(null), STARTUP_UPDATE_CHECK_TIMEOUT_MS);
    function finish(result) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(result);
    }
    channel.port1.onmessage = event => finish(event.data);
    try {
      worker.postMessage({type:"bootstrap-state", protocol:BOOTSTRAP_PROTOCOL}, [channel.port2]);
    } catch {
      channel.port2.close();
      finish(null);
    }
  });
}

async function boot() {
  retry.hidden = true;
  status.textContent = "起動用データを確認しています…";
  try {
    if (!window.isSecureContext || !navigator.serviceWorker)
      throw new Error("HTTPS と Service Worker に対応したブラウザーが必要です。");
    const parent = new URL("./", location.href);
    const installed = await navigator.serviceWorker.getRegistration(parent.href);
    const registration = installed?.scope === parent.href ? installed
      : await navigator.serviceWorker.register("./sw.js", {scope:"./", updateViaCache:"none"});
    const activeRegistration = registration.active ? registration : await navigator.serviceWorker.ready;
    if (activeRegistration.scope !== parent.href)
      throw new Error("起動用の Service Worker の範囲が一致しません。");
    const state = await requestState(activeRegistration.active);
    if (!state?.ok) throw new Error("使用中の配布データを確認できませんでした。");
    if (state.pending) throw new Error("別の画面で Client の更新を確認しています。");
    if (!state.ready) throw new Error(state.hasActive
      ? "使用中の配布データを読み込めませんでした。"
      : "この端末には起動できる配布データがまだありません。");
    location.replace(new URL("./client.html", parent).href);
  } catch (exception) {
    status.textContent = exception.message;
    retry.hidden = false;
  }
}

retry.addEventListener("click", () => void boot());
void boot();
