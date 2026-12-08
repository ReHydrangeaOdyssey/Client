export function disableImportControls(controls) {
  const wasDisabled = controls.map(control => control.disabled);
  for (const control of controls) control.disabled = true;
  return () => controls.forEach((control, index) => { control.disabled = wasDisabled[index]; });
}

export function createAssetImportScreen({
  recovery, assetRecoveryControls, assetRecoveryHelp, recoveryFiles, recoveryFilePicker, pendingList,
  recoveryZip, recoveryZipInput, recoveryFolder, recoveryFolderInput, recoveryDescription, recoveryRetryActions,
  assetImportBack, importSource, importStartActions, importMove,
}) {
  return {
    show(fromTitle, canImport) {
      assetRecoveryControls.hidden = assetRecoveryHelp.hidden = !canImport;
      recoveryFiles.disabled = recoveryFilePicker.disabled = pendingList.disabled = !canImport;
      recoveryZip.disabled = recoveryZipInput.disabled = !canImport;
      const canSelectFolder = typeof window.showDirectoryPicker === "function" || "webkitdirectory" in recoveryFolderInput;
      recoveryFolder.hidden = !canImport;
      recoveryFolder.disabled = recoveryFolderInput.disabled = !canImport || !canSelectFolder;
      document.querySelector("#recovery-folder-unavailable").hidden = !canImport || canSelectFolder;
      recoveryDescription.hidden = recoveryRetryActions.hidden = fromTitle;
      assetImportBack.hidden = !fromTitle;
      recovery.hidden = false;
    },
    showSelection(choice) {
      importSource.hidden = importStartActions.hidden = choice === null;
      importSource.textContent = choice ? `選択：${choice.name}` : "";
      importMove.hidden = !choice?.requestMove;
    },
  };
}
