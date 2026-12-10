function checked(response) {
  const result = JSON.parse(response);
  if (!result.ok) throw new Error("Candidate rejected persisted data");
  return result.value;
}

self.onmessage = async event => {
  if (self.origin !== "null") {
    self.postMessage({ok:false});
    return;
  }
  const {moduleBytes, wasm, saved, manifest, files} = event.data;
  const moduleUrl = URL.createObjectURL(new Blob([moduleBytes], {type:"text/javascript"}));
  try {
    const candidate = await import(moduleUrl);
    await candidate.default({module_or_path:wasm});
    checked(candidate.local_deletion("guard", JSON.stringify([saved.control, null])));
    const catalog = new candidate.GameAssetsCore();
    try {
      checked(catalog.validate(manifest, JSON.stringify(files)));
      checked(catalog.revision_feature_status());
      if (saved.state !== undefined) {
        const state = JSON.stringify(saved.state);
        for (const operation of ["economyInventory", "latestGachaReceipt", "pendingReward"])
          checked(candidate.quest_storage(state, operation, "[]"));
        checked(catalog.home_progress(state, []));
      }
      if (saved.party !== null) checked(catalog.party(saved.party));
      if (saved.characterDisplay != null) checked(candidate.character_display_selections(saved.characterDisplay));
      if (saved.enemyDisplay != null) checked(candidate.enemy_display_selections(saved.enemyDisplay));
    } finally {
      catalog.free();
    }
    self.postMessage({ok:true});
  } catch (error) {
    self.postMessage({ok:false, errorType:error.name});
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
};
