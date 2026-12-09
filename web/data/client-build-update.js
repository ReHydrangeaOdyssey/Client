import {checkPublishedClientBuild} from "./distribution-metadata.js";
import {reportError} from "../shared/error-log.js";
import {boundary} from "../shared/io.js";

export function installClientBuildUpdate() {
  if (!window.isSecureContext || !navigator.serviceWorker || !navigator.locks) return () => {};
  const buttons = [...document.querySelectorAll("[data-client-build-check]")];
  const status = [...document.querySelectorAll("[data-client-build-status]")];
  let activeBuild = null;
  let checking = false;

  function show(message) {
    for (const element of status) element.textContent = message;
  }

  function logFailure(failure, stage, expected, candidate) {
    reportError("CLIENT_BUILD_UPDATE_FAILED", {
      component:"distribution", operation:"check_client_build", exception:failure.exception,
      detail:{stage, path:"static_manifest.json", diagnostic:failure.diagnostic,
        expected_build_id:expected?.id, actual_build_id:candidate?.id ?? failure.actual_build_id,
        expected_sha256:expected?.manifestHash, actual_sha256:candidate?.manifestHash ?? failure.actual_sha256,
        http_status:failure.httpStatus, sw_state:navigator.serviceWorker?.controller?.state ?? "uncontrolled"},
    });
  }

  async function inspect(manual) {
    const expected = activeBuild;
    const workerCheck = boundary(async () => {
      const registration = await navigator.serviceWorker?.getRegistration();
      if (registration) await registration.update();
    });
    const revision = await boundary(() => checkPublishedClientBuild(expected));
    const result = revision.ok ? revision.value : revision;
    if (!result.ok) {
      if (result.diagnostic === "legacy_service_worker_response") {
        await workerCheck;
        show("更新確認を有効にするには、Clientのウィンドウとタブをすべて閉じてから開き直してください。");
        return;
      }
      show("Clientの更新を確認できませんでした。");
      if (result.httpStatus || result.dataType || (result.kind !== "network" && navigator.onLine))
        logFailure(result, "check_manifest", expected);
      return;
    }
    const candidate = result.value;
    const worker = await workerCheck;
    if (!worker.ok) logFailure(worker, "check_service_worker", expected, candidate);
    if (expected && candidate.changed)
      show(`更新あり。現在のBuild ${expected.id}、公開Build ${candidate.id}。`);
    else if (!expected) show(`公開Build ${candidate.id}。保存済みBuildの確認が必要です。`);
    else if (manual) show(`更新はありません。現在のBuild ${expected.id}。`);
    else show("");
  }

  async function check(manual = false) {
    if (checking || (!manual && !activeBuild)) return;
    checking = true;
    for (const button of buttons) button.disabled = true;
    if (manual) show("Clientの更新を確認中…");
    try {
      await navigator.locks.request("reorsg-client-build-check", {ifAvailable:!manual}, async lock => {
        if (lock) await inspect(manual);
      });
    } catch (exception) {
      show("Clientの更新を確認できませんでした。");
      logFailure({exception}, "check_lock", activeBuild);
    } finally {
      checking = false;
      for (const button of buttons) button.disabled = false;
    }
  }

  for (const button of buttons) {
    button.disabled = false;
    button.addEventListener("click", () => void check(true));
  }
  window.addEventListener("online", () => void check());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void check();
  });
  return build => { activeBuild = build; void check(); };
}
