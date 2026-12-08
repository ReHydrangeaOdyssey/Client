import {boundary, digest, fail, ok, assetPolicy, opfsDirectory, writeFile} from "../shared/io.js";
import {corruptData, invalidPublishedData, missingData} from "./data-validation.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId,guardedWrite,generation,withLocks} from "./offline-store.js";
import {acquireQuestLease, questBlocksDataSwitch, resumeQuestCheckpoint} from "../quest/quest-storage.js";
import {presentQuestRetirement} from "../quest/quest-retirement.js";
import {checkOfflineDrawStorage, saveOfflineDraw} from "./offline-economy.js";
import {readSettingText} from "./settings-file.js";
import {describeDisplayModel} from "../graphics/animation-assets.js";
import {inspectManagedRevision, publishVerifiedAssets, recoverManagedRevision, replaceVerifiedAssets, sameInventory} from "./managed-asset-publication.js";
import {managedAssetMarker} from "./managed-asset-paths.js";
import {writeAssetBlob} from "./asset-blob.js";
import {requireSettledAssetOperations} from "./asset-operation-recovery.js";

import {CHARACTER_FALLBACK, download, expectedManifest, clientDataUrl} from "./asset-source.js";

const MANIFEST = "game_assets_manifest.json";
const DECODER = new TextDecoder("utf-8", {fatal: true});
// Preserve BOM bytes so each CSV parser decides its own header contract.
const CSV_DECODER = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
const FEATURE_FILES = new Set(["quest_json", "quest_metadata_json", "gacha_json"]);
const SCENE_INDEX = "./assets/scene/scene_index.json";

function stagePath(source, revision) {
  return ["cache", "game_assets", String(source.commit_sha), revision];
}

async function readFile(directory, name) {
  return new Uint8Array(await (await (await directory.getFileHandle(name)).getFile()).arrayBuffer());
}

async function readQuestInput(entry) {
  try {
    const parts = entry.path.slice(2).split("/");
    const directory = await opfsDirectory(parts.slice(0, -1));
    return await checkedBytes(entry, await readFile(directory, parts.at(-1)));
  } catch (error) {
    if (error.name === "NotFoundError") return missingData("game_assets", entry.path, "checkpoint_input_missing");
    throw error;
  }
}

async function commonFile(entry) {
  let parts = entry.path.slice(2).split("/");
  if (entry.kind === "asset_dictionary") {
    const dictionary = await opfsDirectory(["assets", "dict"]);
    const active = assetPolicy("dictionaryGeneration", DECODER.decode(await readFile(dictionary, "active.json")));
    if (!active.ok) return null;
    parts = ["assets", "dict", "generations", String(active.value.generation_id), ...parts.slice(2)];
  } else if (entry.kind !== "scene_json" && entry.path !== CHARACTER_FALLBACK && entry.path !== SCENE_INDEX) {
    return null;
  }
  const directory = await opfsDirectory(parts.slice(0, -1));
  return readFile(directory, parts.at(-1));
}

async function checkedBytes(entry, bytes) {
  if (bytes.byteLength !== entry.size_bytes) return corruptData("game_assets", entry.path, "size_mismatch");
  if (await digest(bytes) !== entry.sha256) return corruptData("game_assets", entry.path, "hash_mismatch");
  return ok(bytes);
}

async function decodeFile(wasm,entry,bytes,files,checkLocalScene = true) {
  if (entry.kind === "repository_data" || entry.kind === "asset_dictionary") return ok(null);
  if(entry.kind==="scene_json" && checkLocalScene) {
    // Scene bytes also belong to the validated Client build; both expectations must agree.
    const parts=entry.path.slice(2).split("/");
    const directory=await opfsDirectory(parts.slice(0,-1));
    const current=await checkedBytes(entry,await readFile(directory,parts.at(-1)));
    if(!current.ok)throw new Error("SceneのRelease期待値とClient配布物が一致しません: "+entry.path);
  }
  if(entry.kind==="fallback_asset") {
    const mime=wasm.image_mime(entry.path.split(".").at(-1),bytes);
    const bitmap=await createImageBitmap(new Blob([bytes],{type:mime}));
    bitmap.close();
    return ok(null);
  }
  const decoder = ["formation_csv","offline_item_csv"].includes(entry.kind) ? CSV_DECODER : DECODER;
  try {
    files[entry.path] = decoder.decode(bytes);
  } catch {
    return invalidPublishedData("game_assets", entry.path, "invalid_utf8");
  }
  return ok(null);
}

export class GameAssets {
  #wasm;
  #source;
  #core;
  #displayModels;
  #modelLoads = new Map();
  #modelFiles = new Map();
  #published = null;
  #characterFallback = null;
  #questWaves = new WeakMap();
  #clockWave = null;
  #questForeground = true;
  #advancingQuestWaves = new WeakSet();
  #pendingQuestRetirements = new WeakMap();
  #build;
  #playerId;
  #metadata;
  static #rejectedRevision = null;
  constructor(wasm, source, build, playerId = () => null, metadata = null) {
    this.#wasm = wasm;
    this.#source = source;
    this.#build = build;
    this.#playerId = playerId;
    this.#metadata = metadata;
    this.#core = new wasm.GameAssetsCore();
    this.#displayModels = new wasm.DisplayModelRegistry();
  }
  get status() { return JSON.parse(this.#core.status()); }
  #distributionManifest(signal) {
    if (this.#metadata !== null) return this.#metadata.manifest
      ? ok(this.#metadata.manifest)
      : corruptData("game_assets", MANIFEST, "missing_file");
    return expectedManifest(this.#source, signal);
  }
  get hasPublishedCandidate() { return this.#published !== null; }
  get characterIds() { return JSON.parse(this.#core.ids(false)); }
  get questIds() { return JSON.parse(this.#core.ids(true)); }
  get questEntries() { return this.#published ? JSON.parse(this.#core.quest_entries()) : []; }
  validateQuestParty(text) { return JSON.parse(this.#core.party(text)); }
  async questPartyCharacterAbilities() {
    const collections = await navigator.locks.request("asset-storage-io", {mode:"shared"}, async () => {
      const directory = await opfsDirectory(["assets", "memorial", "json", "collection"]).catch(() => null);
      return Promise.all(["CUT", "STICK", "HIT", "SHOOT"].map(async name => {
        if (!directory) return "";
        try { return DECODER.decode(await readFile(directory, name + ".json")); }
        catch { return ""; }
      }));
    });
    return JSON.parse(this.#core.party_character_abilities(collections));
  }
  questReady(id) { return JSON.parse(this.#core.quest_ready(JSON.stringify(id) ?? "null")); }
  questAttackEffect(questId, actorId, ally, display, available = null) {
    return JSON.parse(this.#core.quest_attack_effect(
      questId, actorId, ally, JSON.stringify(display), JSON.stringify(available),
    ));
  }
  questSkillTiming(skillId) { return JSON.parse(this.#core.quest_skill_timing(skillId)); }
  questSkillVoice(skillId) { return JSON.parse(this.#core.quest_skill_voice(skillId)); }
  gachaReady(kind, id) { return JSON.parse(this.#core.gacha_ready(kind, id)); }
  async quoteDraw(kind, id, draws) {
    const marker = this.#published;
    if (!marker) return fail("検証済みの抽選データがありません。");
    const input = JSON.parse(this.#core.gacha_draw_input(kind, id, "null"));
    if (!input.ok) return input;
    const quote = await boundary(() => checkOfflineDrawStorage(input.value.currency, draws));
    if (!quote.ok) return quote;
    if (marker !== this.#published) return fail("抽選データが更新されました。");
    return ok({capacity: quote.value, revision: marker.revision});
  }
  async saveDraw(kind, id, draws, quote) {
    const marker = this.#published;
    if (!marker) return fail("検証済みの抽選データがありません。");
    if (quote?.revision !== marker.revision) return fail("抽選データが更新されました。");
    const input = JSON.parse(this.#core.gacha_draw_input(kind, id, "null"));
    if (!input.ok) return input;
    const verifyTable = () => {
      if (this.#published !== marker) throw new Error("抽選データが更新されました。");
    };
    const saved = await boundary(() => saveOfflineDraw({
      currency: input.value.currency,
      draws,
      quote: quote.capacity,
      playerId: this.#playerId() ?? "0",
      verifyTable,
      prepareDraw: admission => {
        verifyTable();
        const proposal = JSON.parse(this.#core.gacha_draw(kind, id, draws, admission.seed));
        if (!proposal.ok) throw new Error(proposal.error);
        return {
          ...proposal.value,
          gacha_id: id,
          manifest_sha256: marker.revision,
          game_assets_commit: marker.source.commit_sha,
        };
      },
    }));
    return saved.ok ? saved.value : saved;
  }
  initialEconomyState() { return JSON.parse(this.#core.initial_economy_state()); }
  itemBalances(state) { return JSON.parse(this.#core.item_balances(JSON.stringify(state))); }
  offlineItemLabel(id) { return this.#core.offline_item_label(id); }
  questRewardCapacity(id, partyText) {
    return JSON.parse(this.#core.quest_reward_capacity(JSON.stringify(id) ?? "null", partyText));
  }
  async verifyQuestCheckpoint(checkpoint, {restore = false} = {}) {
    const marker = this.#published;
    if (!marker) return {...fail("再開に必要な検証済みゲームデータがありません。"), kind: "missing"};
    const verified = await boundary(async () => {
      let stage, manifest;
      try {
        stage = await opfsDirectory(stagePath(marker.source, marker.revision));
        manifest = await readFile(stage, MANIFEST);
      } catch (error) {
        if (error.name === "NotFoundError") return missingData("game_assets", MANIFEST, "checkpoint_manifest_missing");
        throw error;
      }
      if (await digest(manifest) !== marker.revision)
        return corruptData("game_assets", MANIFEST, "hash_mismatch");
      const plan = JSON.parse(this.#core.quest_checkpoint_inputs(checkpoint, DECODER.decode(manifest)));
      if (!plan.ok) return plan;
      if (plan.value.blocked) return {...plan.value.blocked, dataType:"game_assets"};
      let quest, metadata;
      for (const entry of plan.value.entries) {
        if (marker.unavailable.includes(entry.path))
          return {...fail("Verified Quest inputs are unavailable"), kind: "missing", path: entry.path};
        const checked = await readQuestInput(entry);
        if (!checked.ok) return checked;
        if (entry.kind === "quest_metadata_json") metadata = DECODER.decode(checked.value);
        if (entry.kind === "quest_json") {
          quest = DECODER.decode(checked.value);
          const wave = this.#wasm.quest_checkpoint_wave(quest, plan.value.wave_index);
          if (await digest(wave) !== plan.value.wave_digest)
            return corruptData("game_assets", entry.path, "checkpoint_wave_hash_mismatch");
        }
      }
      if (this.#published !== marker) return fail("照合中にゲームデータが更新されました。");
      if (restore) {
        const wave = this.#core.restore_quest_wave(checkpoint, quest, metadata);
        this.#questWaves.set(wave, {marker, quest});
        return ok(wave);
      }
      return JSON.parse(this.#core.verify_quest_resume(checkpoint, quest, metadata));
    });
    return verified.ok ? verified.value : verified;
  }
  #attachQuestClock(wave) {
    this.#clockWave = wave;
    wave.set_clock_foreground(this.#questForeground);
  }
  activateQuestClock(wave) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    this.#attachQuestClock(wave);
    return ok(null);
  }
  detachQuestClock(wave = this.#clockWave) {
    if (this.#clockWave === wave) this.#clockWave = null;
  }
  setQuestForeground(value) {
    if (this.#questForeground === value) return;
    this.#questForeground = value;
    this.resetQuestClock();
  }
  resetQuestClock() { this.#clockWave?.set_clock_foreground(this.#questForeground); }
  get questForeground() { return this.#questForeground; }
  tickQuestClock(now) {
    this.#clockWave?.tick_clock(now);
  }
  activeQuestBattleHud() {
    return this.#clockWave ? this.#core.quest_battle_hud(this.#clockWave) : null;
  }
  selectActiveQuestAction(manual) {
    return this.#clockWave ? this.selectQuestAction(this.#clockWave, manual) : ok(null);
  }
  changeActiveQuestOption(option, now) {
    const wave = this.#clockWave;
    if (!wave || !this.#questForeground) return;
    if (option === "auto") {
      wave.toggle_battle_auto();
    } else if (option === "speed") {
      wave.cycle_battle_speed_at(now);
    }
  }
  async resumeQuestWave(checkpointDigest) {
    return resumeQuestCheckpoint(checkpointDigest,
      checkpoint => this.verifyQuestCheckpoint(checkpoint, {restore: true}));
  }
  async startQuestWave(questId, readStartInputs) {
    const acquired = await acquireQuestLease();
    if (!acquired.ok) return acquired;
    const storage = acquired.value;
    let started;
    try {
      started = await this.#startQuestWave(questId, readStartInputs, storage);
      return started.ok ? ok({wave: started.value, storage}) : started;
    } finally {
      if (!started?.ok) await storage.release();
    }
  }
  async #startQuestWave(questId, readStartInputs, storage) {
    const marker = this.#published;
    if (!marker) return fail("検証済みのQuestデータがありません。");
    const ready = this.questReady(questId);
    if (!ready.ok) return ready;
    const started = await boundary(async () => {
      let manifest;
      try {
        const stage = await opfsDirectory(stagePath(marker.source, marker.revision));
        manifest = await readFile(stage, MANIFEST);
      } catch (error) {
        if (error.name === "NotFoundError") return missingData("game_assets", MANIFEST, "quest_manifest_missing");
        throw error;
      }
      if (await digest(manifest) !== marker.revision)
        return corruptData("game_assets", MANIFEST, "hash_mismatch");
      const plan = JSON.parse(this.#core.initial_quest_inputs(questId, DECODER.decode(manifest)));
      if (!plan.ok) return plan;
      let quest, metadata;
      for (const entry of plan.value.entries) {
        if (marker.unavailable.includes(entry.path))
          return corruptData("game_assets", entry.path, "checkpoint_input_unavailable");
        const checked = await readQuestInput(entry);
        if (!checked.ok) return checked;
        if (entry.kind === "quest_json") quest = DECODER.decode(checked.value);
        if (entry.kind === "quest_metadata_json") metadata = DECODER.decode(checked.value);
      }
      const recovered = await storage.recoveryState();
      if (!recovered.ok) return recovered;
      if (recovered.value.kind !== "home") return fail("別のQuestの再開または報酬受け取りが必要です。");
      const inputs = await readStartInputs();
      if (!inputs.ok) return inputs;
      const {party_snapshot, party_revision, settings, epochMicroseconds} = inputs.value;
      const party = {schema_version:3, ...party_snapshot, revision:party_revision};
      const capacity = this.questRewardCapacity(questId, JSON.stringify(party));
      if (!capacity.ok) return capacity;
      if (marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
      const allocated = await storage.allocateRun(capacity.value);
      if (!allocated.ok) return allocated;
      if (marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
      const wave = this.#core.prepare_initial_quest_wave(JSON.stringify({
        quest_id: questId, run_id: allocated.value, epoch_microseconds: String(epochMicroseconds),
        auto_mode: settings.auto_mode, speed: settings.speed_multiplier,
        party_snapshot, party_revision, fingerprints: plan.value.fingerprints,
      }), quest, metadata);
      try {
        const saved = await this.#saveQuestWave(wave, storage, {marker, quest});
        if (!saved.ok) return saved;
        this.#questWaves.set(wave, {marker, quest});
        return ok(wave);
      } finally {
        if (!this.#questWaves.has(wave)) wave.free();
      }
    });
    return started.ok ? started.value : started;
  }
  async #saveQuestWave(wave, storage, input) {
    const waveDigest = await digest(this.#wasm.quest_checkpoint_wave(input.quest, wave.wave_index()));
    return storage.savePreparedWave(wave, waveDigest, async checkpoint => {
      if (input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
      const verified = await this.verifyQuestCheckpoint(checkpoint, {restore: true});
      if (!verified.ok) return verified;
      this.#questWaves.delete(verified.value);
      verified.value.free();
      return ok(null);
    });
  }
  prepareQuestNormalTargets(wave, origin) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    return JSON.parse(this.#core.prepare_quest_normal_targets(wave, origin));
  }
  applyQuestNormalHit(wave, index) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) return fail("通常攻撃のヒット番号が不正です。");
    return JSON.parse(this.#core.apply_quest_normal_hit(wave, index));
  }
  reserveQuestAllySkill(wave, instanceId) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    return JSON.parse(this.#core.reserve_quest_ally_skill(wave, instanceId));
  }
  selectQuestAction(wave, manual = null) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    if (!this.#questForeground) return ok(null);
    if (manual !== null) wave.tick_clock(performance.now());
    return JSON.parse(this.#core.select_quest_action(wave, JSON.stringify(manual)));
  }
  questBattleView(wave) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    return JSON.parse(this.#core.quest_battle_view(wave));
  }
  executeQuestAllySkill(wave) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    return JSON.parse(this.#core.execute_quest_ally_skill(wave));
  }
  takeQuestAction(wave) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    return JSON.parse(this.#core.take_quest_action(wave));
  }
  beginQuestStep(wave) {
    if (!this.#questForeground) return ok(null);
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    return JSON.parse(this.#core.begin_quest_step(wave));
  }
  async advanceQuestWave(wave, storage, onRetired) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
    if (this.#advancingQuestWaves.has(wave)) return fail("QuestのWaveを切り替えています。");
    this.#advancingQuestWaves.add(wave);
    try {
      const advanced = await boundary(async () => {
        if (!wave.awaiting_checkpoint()) {
          const retired = await presentQuestRetirement(this.#pendingQuestRetirements, wave, false, onRetired);
          if (!retired.ok) return retired;
          if (input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
          this.#core.prepare_next_quest_wave(wave);
        }
        return this.#saveQuestWave(wave, storage, input);
      });
      return advanced.ok ? advanced.value : advanced;
    } finally {
      this.#advancingQuestWaves.delete(wave);
    }
  }
  async finalizeQuest(wave, storage, onRetired) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published)
      return fail("Questの検証済みデータが更新されました。");
    if (this.#advancingQuestWaves.has(wave)) return fail("Questの終了処理を実行中です。");
    this.#advancingQuestWaves.add(wave);
    try {
      const retired = await presentQuestRetirement(this.#pendingQuestRetirements, wave, true, onRetired);
      if (!retired.ok) return retired;
      if (input.marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
      const result = JSON.parse(this.#core.final_quest_rewards(wave));
      if (!result.ok) return result;
      const {quest_id, quest_run_id, rewards} = result.value;
      const saved = await storage.finalize(quest_run_id, quest_id, rewards,
        checkpoint => JSON.parse(wave.matches_committed_checkpoint(checkpoint)));
      if (saved.ok) {
        this.detachQuestClock(wave);
        await storage.release();
        return saved;
      }
      return saved;
    } finally {
      this.#advancingQuestWaves.delete(wave);
    }
  }
  async finalizeQuestDefeat(wave, storage) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published)
      return fail("Questの検証済みデータが更新されました。");
    const identity = JSON.parse(wave.retry_identity());
    if (!identity.ok) return identity;
    const saved = await storage.finalizeDefeat(identity.value,
      checkpoint => JSON.parse(wave.matches_committed_checkpoint(checkpoint)));
    if (saved.ok) this.detachQuestClock(wave);
    return saved;
  }
  async retryQuestWave(wave, storage) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published)
      return fail("Questの検証済みデータが更新されました。");
    if (this.#advancingQuestWaves.has(wave)) return fail("Questの保存処理を実行中です。");
    this.#advancingQuestWaves.add(wave);
    try {
      const identity = JSON.parse(wave.retry_identity());
      if (!identity.ok) return identity;
      const restored = await this.#saveQuestRetry(storage, identity.value, input.marker);
      if (restored.ok) {
        this.detachQuestClock(wave);
        this.#questWaves.delete(wave);
      }
      return restored;
    } finally {
      this.#advancingQuestWaves.delete(wave);
    }
  }
  async retrySavedQuest(expectedDigest) {
    const acquired = await acquireQuestLease();
    if (!acquired.ok) return acquired;
    const storage = acquired.value;
    let retried;
    try {
      const saved = await storage.recoveryState();
      if (!saved.ok) return saved;
      if (saved.value.kind !== "defeat_confirmation" || saved.checkpointDigest !== expectedDigest)
        return fail("再挑戦する保存データが更新されました。");
      retried = await this.#saveQuestRetry(storage, {...saved.value.result, party:saved.value.party}, this.#published);
      return retried.ok ? ok({wave:retried.value, storage}) : retried;
    } finally {
      if (!retried?.ok) await storage.release();
    }
  }
  async #saveQuestRetry(storage, identity, marker) {
    let prepared = null;
    let adopted = false;
    try {
      const {quest_id, party} = identity;
      const capacity = this.questRewardCapacity(quest_id, JSON.stringify(party));
      if (!capacity.ok) return capacity;
      const saved = await storage.retryCheckpoint(identity, capacity.value, async checkpoint => {
        if (marker !== this.#published) return fail("Questの検証済みデータが更新されました。");
        if (prepared?.text === checkpoint) return ok(null);
        const restored = await this.verifyQuestCheckpoint(checkpoint, {restore:true});
        if (!restored.ok) return restored;
        if (prepared) {
          this.#questWaves.delete(prepared.wave);
          prepared.wave.free();
        }
        prepared = {text: checkpoint, wave: restored.value};
        return ok(null);
      });
      if (!saved.ok) return saved;
      if (prepared?.text !== saved.value) return fail("再挑戦の保存データを確認できませんでした。");
      adopted = true;
      return ok(prepared.wave);
    } finally {
      if (!adopted && prepared) {
        this.#questWaves.delete(prepared.wave);
        prepared.wave.free();
      }
    }
  }
  async abandonDefeatedQuest(wave, storage) {
    const input = this.#questWaves.get(wave);
    if (!input || input.marker !== this.#published)
      return fail("Questの検証済みデータが更新されました。");
    if (this.#advancingQuestWaves.has(wave)) return fail("Questの保存処理を実行中です。");
    const identity = JSON.parse(wave.retry_identity());
    if (!identity.ok) return identity;
    this.#advancingQuestWaves.add(wave);
    try {
      const removed = await storage.deleteCheckpoint(identity.value.quest_run_id, true, identity.value);
      if (removed.ok) {
        this.#questWaves.delete(wave);
        this.detachQuestClock(wave);
        await storage.release();
      }
      return removed;
    } finally {
      this.#advancingQuestWaves.delete(wave);
    }
  }
  updateEnemyDisplay(saved, selection) {
    return JSON.parse(this.#core.update_enemy_display(saved, JSON.stringify(selection), this.#displayModels.active()));
  }
  async loadDisplayModel(id, file, assets, {restore = false} = {}) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return fail("Invalid display model registration ID");
    const attempt = Symbol();
    this.#modelLoads.set(id, attempt);
    try {
      const inspected = await boundary(() => describeDisplayModel(file, assets));
      if (this.#modelLoads.get(id) !== attempt) return fail("Display model registration was superseded");
      if (!inspected.ok) return inspected;
      const {fingerprint, structureSha256, armatures} = inspected.value;
      const result = await boundary(() => withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
        const [characters, enemies] = await Promise.all([
          readSettingText("character_display_selections.json"),
          readSettingText("enemy_display_selections.json"),
        ]);
        if (this.#modelLoads.get(id) !== attempt) return fail("Display model registration was superseded");
        const registered = JSON.parse(this.#displayModels.register_session(id,
          JSON.stringify({structure_sha256:structureSha256, armatures}),
          characters ?? '{"schema_version":2,"selections":[]}',
          enemies ?? '{"schema_version":1,"selections":[]}', restore));
        if (registered.ok) this.#modelFiles.set(id, {file, fingerprint, structureSha256});
        return registered;
      }));
      return result.ok ? result.value : result;
    } finally {
      if (this.#modelLoads.get(id) === attempt) this.#modelLoads.delete(id);
    }
  }
  invalidateDisplayModel(id) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return fail("Invalid display model registration ID");
    this.#displayModels.invalidate(id);
    this.#modelLoads.delete(id);
    this.#modelFiles.delete(id);
    return ok(null);
  }
  updateCharacterDisplay(saved, selection, remove = false) {
    return JSON.parse(this.#core.update_character_display(saved, JSON.stringify(selection), this.#displayModels.active(), remove));
  }
  resolveCharacterDisplay(saved, characterId, orientation) {
    return JSON.parse(this.#core.resolve_character_display(saved, JSON.stringify([characterId, orientation]), this.#displayModels.active()));
  }
  characterMovementModel(saved, characterId, orientation) {
    return this.#movementModel(this.resolveCharacterDisplay(saved, characterId, orientation));
  }
  enemyMovementModel(saved, questId, enemyId, orientation) {
    return this.#movementModel(JSON.parse(this.#core.resolve_enemy_display(saved,
      JSON.stringify([questId, enemyId, orientation]), this.#displayModels.active())));
  }
  #movementModel(resolved) {
    if (!resolved.ok || !resolved.value) return resolved;
    const {structure_ref, armature_name} = resolved.value;
    const model = this.#modelFiles.get(structure_ref);
    return ok(model ? {...model, armatureName:armature_name} : null);
  }
  async prepareCharacterFallback(staticEntry, {redownload = false, signal, onInitial = () => {}} = {}) {
    if (!this.#source) return {...fail("The fallback image release source is not configured"),
      code: "ASSET_DISTRIBUTION_UNCONFIGURED", path: CHARACTER_FALLBACK};
    const result = await boundary(async () => guardedWrite(await generation(), async () => {
      const directory = await opfsDirectory(["assets", "fallback_assets"], true);
      const control = await opfsDirectory(["cache", "game_assets", String(this.#source.commit_sha)], true);
      const recordName = "character-fallback.json";
      let record;
      if (!redownload) {
        try {
          record = JSON.parse(DECODER.decode(await readFile(control, recordName)));
        } catch (error) {
          if (error?.name !== "NotFoundError") throw error;
        }
      }
      const acquiredManifest = !record;
      if (acquiredManifest) {
        if (!redownload) onInitial();
        const manifest = await this.#distributionManifest(signal);
        if (!manifest.ok) return {...manifest, path: CHARACTER_FALLBACK};
        record = {source: this.#source, manifest: new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(manifest.value), sha256: await digest(manifest.value)};
      }
      if (typeof record.manifest !== "string")
        return corruptData("game_assets", CHARACTER_FALLBACK, "invalid_saved_manifest");
      const bytes = new TextEncoder().encode(record.manifest);
      if (record.source?.commit_sha !== this.#source.commit_sha ||
          record.source?.release_tag !== this.#source.release_tag || await digest(bytes) !== record.sha256)
        return corruptData("game_assets", CHARACTER_FALLBACK, "invalid_saved_manifest");
      const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(DECODER.decode(bytes)));
      if (!parsed.ok) return corruptData("game_assets", CHARACTER_FALLBACK, parsed.error);
      const entry = parsed.value.files.find(file => file.kind === "fallback_asset" && file.path === CHARACTER_FALLBACK);
      if (!entry) return corruptData("game_assets", CHARACTER_FALLBACK, "missing_manifest_entry");
      if (staticEntry && (staticEntry.size_bytes !== entry.size_bytes || staticEntry.sha256 !== entry.sha256))
        return corruptData("game_assets", CHARACTER_FALLBACK, "static_manifest_mismatch");
      let image;
      if (!redownload) {
        try {
          image = await readFile(directory, "character.png");
        } catch (error) {
          if (error?.name !== "NotFoundError") throw error;
        }
      }
      const received = image ? ok(image) : await download(clientDataUrl(CHARACTER_FALLBACK), entry.size_bytes, {signal});
      if (!received.ok) return {...received, path: CHARACTER_FALLBACK};
      const checked = await checkedBytes(entry, received.value);
      if (!checked.ok) return checked;
      const decoded = await boundary(() => decodeFile(this.#wasm, entry, checked.value, {}));
      if (!decoded.ok) return corruptData("game_assets", CHARACTER_FALLBACK, decoded.error);
      if (!decoded.value.ok) return decoded.value;
      signal?.throwIfAborted();
      if (!image) {
        await writeFile(directory, "character.png", checked.value);
        const saved = await checkedBytes(entry, await readFile(directory, "character.png"));
        if (!saved.ok) return saved;
      }
      if (acquiredManifest) await writeFile(control, recordName, JSON.stringify(record));
      this.#characterFallback = entry;
      return ok(null);
    }));
    return result.ok ? result.value : {...result, path: CHARACTER_FALLBACK};
  }

  async needsInitialGameData() {
    if (!this.#source) return false;
    try {
      const control = await opfsDirectory(["cache", "game_assets"]);
      await control.getFileHandle("candidate.json");
      return false;
    } catch (error) {
      if (error.name === "NotFoundError") return true;
      throw error;
    }
  }

  async readCharacterFallbackImage() {
    const entry = this.#characterFallback;
    if (!entry) return corruptData("game_assets", CHARACTER_FALLBACK, "fallback_not_ready");
    const result = await boundary(async () => {
      const directory = await opfsDirectory(["assets", "fallback_assets"]);
      const checked = await checkedBytes(entry, await readFile(directory, "character.png"));
      if (!checked.ok) return checked;
      const mime = this.#wasm.image_mime("png", checked.value);
      const bitmap = await createImageBitmap(new Blob([checked.value], {type:mime}));
      if (this.#characterFallback === entry) return ok(bitmap);
      bitmap.close();
      return corruptData("game_assets", CHARACTER_FALLBACK, "fallback_changed");
    });
    return result.ok ? result.value : corruptData("game_assets", CHARACTER_FALLBACK, result.error);
  }

  async prepare({redownload = false, onProgress = () => {}, signal} = {}) {
    if (!navigator.locks) return fail("ゲームデータの排他保存を利用できません。");
    const result = await boundary(async () => guardedWrite(await generation(),
      () => navigator.locks.request("reorsg-game-assets", {mode: "exclusive"}, async () => {
        const prepared = await boundary(() => this.#prepare(redownload, onProgress, signal));
        const status = prepared.ok ? prepared.value : prepared;
        if (!this.#published) this.#core.set_status(JSON.stringify(status));
        return status;
      })));
    return result.ok ? result.value : result;
  }
  async stageRevision({source, manifest, sharedAssets}, onProgress = () => {}) {
    const validated = assetPolicy("source", source);
    if (!validated.ok) return validated;
    const result = await boundary(async () => guardedWrite(await generation(),
      () => navigator.locks.request("reorsg-game-assets", {mode:"exclusive"}, () =>
        this.#stageCandidate({source:validated.value, manifest, sharedAssets, onProgress, stageOnly:true}))));
    return result.ok ? result.value : result;
  }
  async #prepare(redownload, onProgress, signal) {
    signal?.throwIfAborted();
    const saved = !redownload || !this.#published ? await this.#local(onProgress) : null;
    const activated = await this.#activateStagedRevision(onProgress, signal);
    if (activated) return activated;
    if (!redownload) {
      // Only an absent local collection triggers initial acquisition. Corruption is explicit retry.
      if (saved.code !== "GAME_ASSET_CANDIDATE_NOT_STORED") return saved;
    }
    signal?.throwIfAborted();
    onProgress("ゲームデータの目録を確認中", 0, null);
    const received = await this.#distributionManifest(signal);
    if (!received.ok) return received;
    return this.#stageCandidate({source:this.#source, manifest:received.value, redownload, onProgress, signal});
  }
  async #activateStagedRevision(onProgress, signal) {
    if (!this.#source || !this.#metadata?.manifest) return null;
    const revision = await digest(this.#metadata.manifest);
    const source = this.#source;
    let previous = this.#published;
    if (!previous) {
      try {
        previous = await managedAssetMarker(await opfsDirectory(["cache", "game_assets"]), "candidate.json");
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
      }
    }
    if (!previous) return null;
    if (previous.revision === revision && previous.source.commit_sha === source.commit_sha &&
        previous.source.release_tag === source.release_tag) return null;
    const stage = await boundary(() => opfsDirectory(stagePath(source, revision)));
    if (!stage.ok || (await managedAssetMarker(stage.value, "update-journal.json"))?.stage !== "verified")
      return null;
    const marker = {source, revision, build:this.#build, unavailable:[]};
    const candidate = new this.#wasm.GameAssetsCore();
    try {
      const validated = await this.#readStage(marker, onProgress, candidate);
      if (!validated.ok) return validated;
      if (validated.failures?.length) return {...validated.failures[0], failures:validated.failures};
      const ready = JSON.parse(candidate.revision_feature_status());
      if (!ready.ok) return ready;
      return await withLocks(["reorsg-quest-run"], async () => {
        signal?.throwIfAborted();
        if (await questBlocksDataSwitch())
          return {...fail("進行中のQuestまたは未確認の報酬があるため、ゲームデータの切り替えを保留しました。"), kind:"deferred"};
        await requireSettledAssetOperations();
        const control = await opfsDirectory(["cache", "game_assets"]);
        const result = await replaceVerifiedAssets(control, marker);
        if (!result.ok) return result;
        const previousCore = this.#core;
        this.#core = candidate;
        this.#published = {...marker, materialized:true};
        previousCore.free();
        return validated;
      });
    } finally {
      if (this.#core !== candidate) candidate.free();
    }
  }
  async #stageCandidate({source, manifest, sharedAssets, redownload = false, onProgress, signal, stageOnly = false}) {
    const text = DECODER.decode(manifest);
    const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(text));
    if (!parsed.ok) return corruptData("game_assets", MANIFEST, parsed.error);
    if (sharedAssets !== undefined) {
      const verified = assetPolicy("sharedDistributionAssets", sharedAssets, parsed.value.files);
      if (!verified.ok) return invalidPublishedData("game_assets", MANIFEST, verified.error);
    }
    const checkLocalScene = sharedAssets === undefined;
    const revision = await digest(manifest);
    const rejected = GameAssets.#rejectedRevision;
    if (rejected?.revision === revision && rejected.build === this.#build
        && rejected.source.commit_sha === source.commit_sha
        && rejected.source.release_tag === source.release_tag)
      return {...rejected.failure, previousActive: this.#published !== null};
    await requireSettledAssetOperations();
    const stage = await opfsDirectory(stagePath(source, revision), true);
    const previousStage = stageOnly ? await this.#publishedStage() : null;
    const journal = {
      operation_id: await allocateLocalId("operation_id"),
      target_identity: {unit: "game_assets_candidate", source},
      manifest_sha256: revision,
      files: parsed.value.files,
    };
    const recordStage = status => writeFile(stage, "update-journal.json",
      JSON.stringify({...journal, stage: status}));
    await recordStage("staging");
    const files = {};
    const failures = [];
    let sharedFailure = false;
    const total = parsed.value.files.length;
    let bytesTotal = parsed.value.files.reduce((sum, entry) => sum + entry.size_bytes, 0);
    let receivedBytes = 0;
    let completed = 0;
    onProgress("ゲームデータを取得・検証中", completed, total);
    for (const entry of parsed.value.files) {
      signal?.throwIfAborted();
      if (!redownload) {
        const saved = await this.#readEntry(stage, entry, files, checkLocalScene);
        if (saved.ok) {
          bytesTotal -= entry.size_bytes;
          onProgress("ゲームデータを取得・検証中", ++completed, total, {received:receivedBytes, total:bytesTotal});
          continue;
        }
        if (saved.kind === "invalid_published_data") {
          failures.push(saved);
          sharedFailure = true;
          bytesTotal -= entry.size_bytes;
          continue;
        }
      }
      const reusable = await this.#reuseCommonEntry(stage, entry, files, checkLocalScene)
        ?? (previousStage && await this.#reusePublishedEntry(previousStage, stage, entry, files, checkLocalScene));
      if (reusable?.ok) {
        bytesTotal -= entry.size_bytes;
        onProgress("ゲームデータを取得・検証中", ++completed, total, {received:receivedBytes, total:bytesTotal});
        continue;
      }
      let currentBytes = 0;
      const prepared = await boundary(() => this.#stageFile(entry, stage, files, signal, count => {
        currentBytes = count;
        onProgress("ゲームデータを取得・検証中", completed, total,
          {received: receivedBytes + currentBytes, total: bytesTotal});
      }, checkLocalScene));
      receivedBytes += currentBytes;
      signal?.throwIfAborted();
      const outcome = prepared.ok ? prepared.value : prepared;
      if (!outcome.ok) {
        failures.push({...outcome, path: entry.path});
        if (!FEATURE_FILES.has(entry.kind) || outcome.kind === "invalid_published_data") sharedFailure = true;
      } else {
        onProgress("ゲームデータを取得・検証中", ++completed, total);
      }
    }
    // Keep verified files available for staging recovery while the collection is incomplete.
    const previous = this.#published;
    const unavailable = failures.map(failure => failure.path);
    // A missing installed copy can be repaired even if the list of files
    // already unavailable in this revision stays the same.
    const preservesPrevious = sameInventory(previous, {revision, source}) && previous.build === this.#build
      && unavailable.every(path => previous.unavailable.includes(path));
    if (failures.length && (stageOnly || sharedFailure || (previous && !preservesPrevious))) {
      const invalid = failures.find(failure => failure.kind === "invalid_published_data");
      const failure = {...(invalid ?? failures[0]), failures, previousActive:previous !== null};
      if (invalid && failures.every(entry => entry.kind === "invalid_published_data")) {
        GameAssets.#rejectedRevision = {revision, build:this.#build, source, failure};
      }
      return failure;
    }
    const candidate = new this.#wasm.GameAssetsCore();
    try {
      const result = JSON.parse(candidate.validate(text, JSON.stringify(files)));
      if (result.kind === "corrupt") {
        return this.#catalogFailure(result, {revision, build: this.#build, source}, failures);
      }
      if (failures.length) result.failures = failures;
      if (stageOnly) {
        if (!result.ok) return result;
        const ready = JSON.parse(candidate.revision_feature_status());
        if (!ready.ok) return ready;
        const control = await opfsDirectory(["cache", "game_assets"], true);
        const inspected = await inspectManagedRevision(control, parsed.value.files);
        if (!inspected.ok) return inspected;
      }
      await writeFile(stage, MANIFEST, manifest);
      if (!failures.length) await recordStage("verified");
      if (stageOnly) return {...result, staged:true, stagedRevision:{source,revision}};
      return await withLocks(["reorsg-quest-run"], async () => {
        signal?.throwIfAborted();
        const control = await opfsDirectory(["cache", "game_assets"], true);
        const marker = {revision, source, build: this.#build, unavailable};
        const active = await managedAssetMarker(control, "candidate.json");
        // Restoring the same bytes does not change the checkpoint's input fingerprints.
        const sameRevision = sameInventory(active, marker) && active.build === marker.build;
        if (!sameRevision && await questBlocksDataSwitch())
          return {...fail("進行中のQuestまたは未確認の報酬があるため、ゲームデータの切り替えを保留しました。"),
            kind: "deferred"};
        await requireSettledAssetOperations();
        const published = await publishVerifiedAssets(control, stage, marker, parsed.value.files);
        if (!published.ok) return published;
        result.publication = {stored: total - unavailable.length, total};
        candidate.set_status(JSON.stringify(result));
        const previousCore = this.#core;
        this.#core = candidate;
        this.#published = marker;
        previousCore.free();
        return result;
      });
    } finally {
      if (this.#core !== candidate) candidate.free();
    }
  }
  async #publishedStage() {
    if (!this.#published) return null;
    const {source, revision} = this.#published;
    try {
      return await opfsDirectory(stagePath(source, revision));
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
  }
  async #reusePublishedEntry(previousStage, stage, entry, files, checkLocalScene) {
    let file;
    const verified = await this.#readVerifiedEntry(entry, files, async () => {
      file = await (await previousStage.getFileHandle(entry.sha256)).getFile();
      return file;
    }, checkLocalScene);
    if (!verified.ok) return null;
    await writeAssetBlob(stage, entry.sha256, file, undefined, entry.sha256);
    return verified;
  }
  async #reuseCommonEntry(stage, entry, files, checkLocalScene) {
    let bytes;
    try {
      bytes = await commonFile(entry);
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
    if (!bytes || !(await checkedBytes(entry, bytes)).ok) return null;
    await writeFile(stage, entry.sha256, bytes);
    return this.#readEntry(stage, entry, files, checkLocalScene);
  }
  async #stageFile(entry, stage, files, signal, onBytes, checkLocalScene) {
    const received = await download(clientDataUrl(entry.path), entry.size_bytes, {signal, onBytes});
    if (!received.ok) return received;
    const checked = await checkedBytes(entry, received.value);
    if (!checked.ok) return checked;
    await writeFile(stage, entry.sha256, checked.value);
    return this.#readEntry(stage, entry, files, checkLocalScene);
  }
  async #readEntry(stage, entry, files, checkLocalScene) {
    return this.#readVerifiedEntry(entry, files, async () =>
      (await stage.getFileHandle(entry.sha256)).getFile(), checkLocalScene);
  }
  async #readVerifiedEntry(entry, files, openFile, checkLocalScene) {
    const saved = await boundary(async () => {
      let file;
      try {
        file = await openFile();
      } catch (error) {
        if (error.name === "NotFoundError") return missingData("game_assets", entry.path, "missing_saved_file");
        throw error;
      }
      if (file.size !== entry.size_bytes) return corruptData("game_assets", entry.path, "size_mismatch");
      const checked = await checkedBytes(entry, new Uint8Array(await file.arrayBuffer()));
      if (!checked.ok) return checked;
      const decoded = await decodeFile(this.#wasm, entry, checked.value, files, checkLocalScene);
      if (decoded.diagnostic === "invalid_utf8" && FEATURE_FILES.has(entry.kind)) {
        files[entry.path] = null;
        return ok(null);
      }
      return decoded;
    });
    return saved.ok ? saved.value : corruptData("game_assets", entry.path, saved.error);
  }
  async #local(onProgress) {
    onProgress("保存済みゲームデータの目録を確認中", 0, null);
    let marker;
    try {
      const control = await opfsDirectory(["cache", "game_assets"]);
      await recoverManagedRevision(control);
      marker = JSON.parse(DECODER.decode(await readFile(control, "candidate.json")));
    } catch (error) {
      if (error.reason === "writer_stop_unconfirmed") throw error;
      if (error.name === "NotFoundError") return {...fail("ゲームデータが未取得です。"),
        kind: "missing", code: "GAME_ASSET_CANDIDATE_NOT_STORED"};
      return corruptData("game_assets", MANIFEST, "invalid_local_marker");
    }
    if (!assetPolicy("revision", marker?.revision).ok) return corruptData("game_assets", MANIFEST, "invalid_revision");
    if (!assetPolicy("source", marker?.source).ok) return corruptData("game_assets", MANIFEST, "invalid_source");
    const saved = await boundary(() => this.#readStage(marker, onProgress));
    return saved.ok ? saved.value : corruptData("game_assets", MANIFEST, "missing_file_or_invalid_encoding");
  }
  async #readStage({source, revision, build, unavailable = [], materialized = false}, onProgress, candidate) {
    const stage = await opfsDirectory(stagePath(source, revision));
    const raw = await readFile(stage, MANIFEST);
    if (await digest(raw) !== revision) return corruptData("game_assets", MANIFEST, "hash_mismatch");
    const text = DECODER.decode(raw);
    const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(text));
    if (!parsed.ok) return corruptData("game_assets", MANIFEST, parsed.error);
    const featurePaths = new Set(parsed.value.files.filter(entry => FEATURE_FILES.has(entry.kind))
      .map(entry => entry.path));
    if (!Array.isArray(unavailable) || unavailable.some(path => !featurePaths.has(path)))
      return corruptData("game_assets", MANIFEST, "invalid_local_marker");
    const skipped = new Set(unavailable);
    const failures = [];
    const files = {};
    const total = parsed.value.files.length;
    onProgress("保存済みゲームデータを検証中", 0, total);
    let completed = 0;
    for (const entry of parsed.value.files) {
      if (skipped.has(entry.path)) {
        failures.push(missingData("game_assets", entry.path, "missing_saved_file"));
        continue;
      }
      const checked = materialized
        ? await this.#readInstalledEntry(entry, files)
        : await this.#readEntry(stage, entry, files);
      if (!checked.ok) {
        if (!FEATURE_FILES.has(entry.kind) || checked.kind === "invalid_published_data") return checked;
        failures.push(checked);
        continue;
      }
      onProgress("保存済みゲームデータを検証中", ++completed, total);
    }
    return this.#validate(text, files, failures, {source, revision, build, unavailable, materialized}, total, candidate);
  }
  async #readInstalledEntry(entry, files) {
    return this.#readVerifiedEntry(entry, files, async () => {
      const parts = entry.path.slice(2).split("/");
      const directory = await opfsDirectory(parts.slice(0, -1));
      return (await directory.getFileHandle(parts.at(-1))).getFile();
    });
  }
  #validate(manifest, files, failures, marker, total, candidate = this.#core) {
    const result = JSON.parse(candidate.validate(manifest, JSON.stringify(files)));
    if (result.kind === "corrupt") return this.#catalogFailure(result, marker, failures);
    if (result.kind !== "corrupt") {
      if (failures.length) result.failures = failures;
      if (marker.materialized) result.publication = {stored:total - failures.length, total};
      candidate.set_status(JSON.stringify(result));
      if (candidate === this.#core) this.#published = marker;
    }
    return result;
  }
  #catalogFailure(result, {source, revision, build}, failures) {
    const duplicate = result.diagnostic === "duplicate_id";
    if (failures.length && !duplicate) return {...failures[0], failures};
    const failure = invalidPublishedData(result.dataType, result.path, result.diagnostic);
    if (duplicate) failure.code = "MASTER_DUPLICATE_ID";
    const outcome = {...result, ...failure,
      commitSha: source.commit_sha, previousActive: this.#published !== null};
    if (failures.length) outcome.failures = [failure, ...failures];
    else GameAssets.#rejectedRevision = {revision, build, source, failure: outcome};
    return outcome;
  }
}
