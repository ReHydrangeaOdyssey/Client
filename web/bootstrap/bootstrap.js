const status = document.querySelector("#boot-status");
const retry = document.querySelector("#boot-retry");
const install = document.querySelector("#boot-install");
const repair = document.querySelector("#boot-repair");
const BOOTSTRAP_PROTOCOL = 1;
const STARTUP_UPDATE_CHECK_TIMEOUT_MS = 2500;

function requestBootstrap(worker, type, timeout = STARTUP_UPDATE_CHECK_TIMEOUT_MS) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => finish(null), timeout);
    function finish(result) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(result);
    }
    channel.port1.onmessage = event => finish(event.data);
    try {
      worker.postMessage({type, protocol:BOOTSTRAP_PROTOCOL}, [channel.port2]);
    } catch {
      channel.port2.close();
      finish(null);
    }
  });
}

async function boot(forceRecovery = new URL(location.href).searchParams.get("repair") === "build") {
  retry.hidden = true;
  install.hidden = true;
  repair.hidden = true;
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
    const state = await requestBootstrap(activeRegistration.active, "bootstrap-state");
    if (!state?.ok) throw new Error("使用中の配布データを確認できませんでした。");
    if (state.pending) throw new Error("別の画面で Client の更新を確認しています。");
    if (!state.ready || forceRecovery) {
      if (state.hasActive) {
        status.textContent = "使用中の配布データを固定世代から修復できます。";
        repair.hidden = false;
        retry.hidden = false;
        return;
      }
      status.textContent = "この端末で初めて起動するには、配布データが必要です。";
      install.hidden = false;
      return;
    }
    location.replace(new URL("./client.html", parent).href);
  } catch (exception) {
    status.textContent = exception.message;
    retry.hidden = false;
  }
}

async function acquire(repairing) {
  install.disabled = true;
  repair.disabled = true;
  retry.hidden = true;
  status.textContent = repairing ? "使用中の配布目録を確認しています…" : "初回の配布目録を確認しています…";
  try {
    const controller = navigator.serviceWorker.controller;
    if (!controller) throw new Error("起動用の Service Worker が準備中です。準備ができたら再試行してください。");
    const prepared = await requestBootstrap(controller, repairing ? "bootstrap-repair-prepare" : "bootstrap-prepare", 15_000);
    if (prepared?.reason === "fixed_build_unavailable")
      throw new Error("使用中の Build の固定配布が終了しているため、この世代は修復できません。");
    if (prepared?.reason === "fixed_build_manifest_conflict")
      throw new Error("固定世代の目録が保存済みの SHA-256 と一致しません。");
    if (!prepared?.ok || !/^[a-f0-9]{64}$/.test(prepared.hash))
      throw new Error("固定世代の配布目録を確認できませんでした。");
    const installer = await import(`./__bootstrap_install/${prepared.hash}/data/bootstrap-install.js`);
    const action = repairing ? installer.repairInstalledBuild : installer.installFirstBuild;
    const result = await action({...prepared, onProgress(task, done, total) {
      status.textContent = `${task} ${done}/${total}`;
    }});
    if (!result.ok) throw new Error(result.error);
    await boot(false);
  } catch (exception) {
    status.textContent = exception.message;
    retry.hidden = false;
  } finally {
    install.disabled = false;
    repair.disabled = false;
  }
}

install.addEventListener("click", () => void acquire(false));
repair.addEventListener("click", () => void acquire(true));
retry.addEventListener("click", () => void boot(false));
void boot();
