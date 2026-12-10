import {boundary, digest, fail, ok} from "../../shared/io.js";
import {corruptData} from "../../data/distribution/distribution-errors.js";
import {DECODER, readQuestInput, readQuestManifest} from "../../data/game-assets/game-assets-files.js";

export const QUEST_DATA_CHANGED = "Questの検証済みデータが更新されました。";

function catalogQuestWaveDigest(wasm, quest, waveIndex) {
  return digest(wasm.quest_checkpoint_wave(quest, waveIndex));
}

export async function verifyCatalogQuestCheckpoint(wasm, readCatalog, rememberWave, checkpoint,
  {restore = false, current = () => true} = {}) {
  const {marker} = readCatalog();
  if (!marker) return {...fail("再開に必要な検証済みゲームデータがありません。"), kind: "missing"};
  const verified = await boundary(async () => {
    const manifest = await readQuestManifest(marker, "checkpoint_manifest_missing");
    if (!manifest.ok) return manifest;
    const plan = JSON.parse(readCatalog().core.quest_checkpoint_inputs(checkpoint, DECODER.decode(manifest.value)));
    if (!plan.ok) return plan;
    if (plan.value.blocked) return {...plan.value.blocked, dataType:"game_assets"};
    const input = await readCatalogQuestInputs(wasm, marker, plan.value, {resume: true, current});
    if (!input.ok) return input;
    const {quest, metadata} = input.value;
    if (readCatalog().marker !== marker) return fail("照合中にゲームデータが更新されました。");
    if (restore) {
      if (!current()) return fail("クエストの再開操作が更新されました。");
      const wave = readCatalog().core.restore_quest_wave(checkpoint, quest, metadata);
      rememberWave(wave, {marker, quest});
      return ok(wave);
    }
    return JSON.parse(readCatalog().core.verify_quest_resume(checkpoint, quest, metadata));
  });
  return verified.ok ? verified.value : verified;
}
export async function readCatalogQuestInputs(wasm, marker, plan, {resume = false, current = () => true} = {}) {
  let quest, metadata;
  for (const entry of plan.entries) {
    if (!current()) return fail("クエストデータの準備要求が失効しました。");
    if (marker.unavailable.includes(entry.path)) {
      return resume
        ? {...fail("Verified Quest inputs are unavailable"), kind: "missing", path: entry.path}
        : corruptData("game_assets", entry.path, "checkpoint_input_unavailable");
    }
    const checked = await readQuestInput(entry, marker.clientBuildId);
    if (!checked.ok) return checked;
    if (entry.kind === "quest_metadata_json") metadata = DECODER.decode(checked.value);
    if (entry.kind !== "quest_json") continue;
    quest = DECODER.decode(checked.value);
    if (resume) {
      if (await catalogQuestWaveDigest(wasm, quest, plan.wave_index) !== plan.wave_digest)
        return corruptData("game_assets", entry.path, "checkpoint_wave_hash_mismatch");
    }
  }
  return ok({quest, metadata});
}

export async function saveCatalogQuestWave(wasm, context, wave, storage, input, current) {
  const waveDigest = await catalogQuestWaveDigest(wasm, input.quest, wave.wave_index());
  return storage.savePreparedWave(wave, waveDigest, async checkpoint => {
    if (input.marker !== context.readMarker()) return fail(QUEST_DATA_CHANGED);
    if (!current()) return fail("クエストの開始操作が更新されました。");
    if (input.verify) {
      const verifiedParty = await input.verify();
      if (!verifiedParty.ok) return verifiedParty;
    }
    const verified = await context.verifyQuestCheckpoint(checkpoint, {restore: true});
    if (!verified.ok) return verified;
    context.forgetWave(verified.value);
    verified.value.free();
    return ok(null);
  }, current);
}
