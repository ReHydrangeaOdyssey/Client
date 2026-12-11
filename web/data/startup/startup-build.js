import {boundary, fail, ok} from "../../shared/io.js";
import {setRustCore} from "../../shared/rust-core.js";
import {resolveStartupBuild, syncActiveBuildDictionary} from "../client-build/client-build-startup.js";
import {selectClientBuild} from "../client-build/client-build-storage.js";
import {recoverBuildDictionary} from "../client-build/client-build-dictionary-journal.js";
import {validateStaticSources} from "../distribution/static-source-validation.js";

let validateDistributionSources;

export async function prepareStartupBuild(initializeLocalSettings, signal) {
  if (!window.isSecureContext || !navigator.storage?.getDirectory || !navigator.serviceWorker)
    return {...fail("Missing secure context, local file storage or Service Worker support"),
      startupCode: "BROWSER_UNSUPPORTED",
      startupMessage: "オフライン保存に対応したブラウザーで、HTTPSのアドレスを開いてください。"};
  const wasmAttempt = await boundary(async () => {
    const module = await import("../../pkg/reorsg_client.js");
    await module.default();
    return module;
  });
  signal?.throwIfAborted();
  if (!wasmAttempt.ok) return {...wasmAttempt,
    exception:wasmAttempt.exception, logContext:{stage:"initialize_wasm", path:"pkg/reorsg_client.js"},
    startupCode: "WASM_INITIALIZE_FAILED",
    startupMessage: "ゲームの実行に必要な WebAssembly を読み込めませんでした。ページを再読み込みしてください。"};
  const wasm = wasmAttempt.value;
  const pageId = Number(document.querySelector('meta[name="client-build-id"]')?.content);
  const startupBuild = await resolveStartupBuild(pageId);
  signal?.throwIfAborted();
  if (!startupBuild.ok) return startupBuild;
  if (startupBuild.value?.pending) return fail("試験起動中はゲームを開始できません。");
  const versioned = startupBuild.value.active;
  selectClientBuild(versioned);
  validateDistributionSources ??= (files, unavailable, scenePaths) =>
    validateStaticSources(wasm, files, unavailable, scenePaths);
  setRustCore(wasm);
  initializeLocalSettings();
  await recoverBuildDictionary();
  signal?.throwIfAborted();
  const dictionaryPointer = await boundary(() => syncActiveBuildDictionary(versioned));
  signal?.throwIfAborted();
  if (!dictionaryPointer.ok) return {...dictionaryPointer,
    exception:dictionaryPointer.exception,
    startupCode:dictionaryPointer.code ?? "DICTIONARY_POINTER_SYNC_FAILED",
    startupMessage:"使用中の素材辞書の参照情報を確認できませんでした。",
    logContext:{stage:"sync_active_dictionary_pointer", path:"./assets/dict/active.json"},
  };
  return ok({wasm, pageId, versioned, interrupted:startupBuild.value.interrupted, validateDistributionSources});
}
