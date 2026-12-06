import("./app.js").catch(error => {
  const code = "STARTUP_MODULE_LOAD_FAILED";
  console.error(code, error);
  document.querySelector("#message").textContent =
    `ゲームの起動に必要なファイルを読み込めませんでした。ページを再読み込みしてください。\nエラーコード：${code}`;
  document.querySelector("#startup-loading-image").hidden = true;
  document.querySelector("#startup-progress").hidden = true;
  document.querySelector("#startup-progress-count").hidden = true;
  document.querySelector("#retry").disabled = true;
  document.querySelector("#redownload").disabled = true;
  document.querySelector("#recovery").hidden = false;
  document.querySelector("#reload").addEventListener("click", () => location.reload());
});
