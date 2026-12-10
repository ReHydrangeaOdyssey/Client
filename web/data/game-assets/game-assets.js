import {QuestClock} from "../../quest/battle/quest-clock.js";
import {CharacterFallback} from "./character-fallback.js";
import {boundary, digest, fail, ok, assetPolicy, opfsDirectory, readDirectoryFile, writeFile} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {corruptData, invalidPublishedData} from "../distribution/distribution-errors.js";
import {QUEST_RUN_LOCK, allocateLocalId,guardedWrite,generation,withLocks} from "../storage/offline-store.js";
import {acquireQuestLease, questBlocksDataSwitch, resumeQuestCheckpoint} from "../../quest/storage/quest-storage.js";
import {presentQuestRetirement} from "../../quest/battle/quest-retirement.js";
import {checkOfflineDrawStorage, readOfflineHomeProgress, saveOfflineDraw} from "../../economy/offline-economy.js";
import {DisplayModelSessions} from "./display-model-sessions.js";
import {inspectManagedRevision, publishVerifiedAssets, recoverManagedRevision, replaceVerifiedAssets, sameInventory} from "../managed-assets/managed-asset-publication.js";
import {managedAssetMarker} from "../managed-assets/managed-asset-paths.js";
import {DECODER, MANIFEST, collectSavedEntries, parseGameAssetsManifest, readFile, readQuestInput, readQuestManifest, stagePath} from "./game-assets-files.js";
import {collectStagedEntries} from "./game-assets-staging.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {repairFixedFeatureFiles} from "./game-assets-fixed-repair.js";

import {expectedManifest, sameAssetSource} from "./asset-source.js";


const QUEST_DATA_CHANGED = "Questの検証済みデータが更新されました。";

function withGameAssetsWriter(write) {
  return boundary(async () => guardedWrite(await generation(),
    () => navigator.locks.request("reorsg-game-assets", {mode: "exclusive"}, write)));
}

function deferredGameAssetsSwitch() {
  return {...fail("進行中のQuestまたは未確認の報酬があるため、ゲームデータの切り替えを保留しました。"),
    kind: "deferred"};
}

export class GameAssets {
  #wasm;
  #source;
  #core;
  #displayModels;
  #published = null;
  #characterFallback;
  #questWaves = new WeakMap();
  #questClock = new QuestClock();
  #advancingQuestWaves = new WeakSet();
  #pendingQuestRetirements = new WeakMap();
  #build;
  #playerId;
  #metadata;
  #clientBuild;
  #fixedPreparation = Promise.resolve();
  #unreadableFixedFeatures = new Map();
  static #rejectedRevision = null;
  constructor(wasm, source, build, playerId = () => null, metadata = null, clientBuild = null) {
    this.#wasm = wasm;
    this.#source = source;
    this.#build = build;
    this.#playerId = playerId;
    this.#metadata = metadata;
    this.#clientBuild = clientBuild;
    this.#core = new wasm.GameAssetsCore();
    this.#displayModels = new DisplayModelSessions(wasm);
    this.#characterFallback = new CharacterFallback(wasm, source, signal => this.#distributionManifest(signal), clientBuild?.id);
  }
  get status() { return JSON.parse(this.#core.status()); }
  #distributionManifest(signal) {
    if (this.#metadata !== null) return this.#metadata.manifest
      ? ok(this.#metadata.manifest)
      : corruptData("game_assets", MANIFEST, "missing_file");
    return expectedManifest(this.#source, signal);
  }
  get hasPublishedCandidate() { return this.#published !== null; }
  get hasVerifiedCharacterMaster() {
    return this.hasPublishedCandidate && !this.status.blockers?.includes("missing_character_csv");
  }
  get characterIds() { return JSON.parse(this.#core.ids(false)); }
  get questIds() { return JSON.parse(this.#core.ids(true)); }
  get questEntries() { return this.#published ? JSON.parse(this.#core.quest_entries()) : []; }
  get questCatalogRevision() { return this.#published?.revision ?? null; }
  validateQuestParty(text) { return JSON.parse(this.#core.party(text)); }
  async questPartyCharacterAbilities() {
    return JSON.parse(this.#core.party_character_abilities(await this.#characterCollections()));
  }
  async characterChoices() {
    return JSON.parse(this.#core.character_choices(await this.#characterCollections()));
  }
  async #characterCollections() {
    const names = ["CUT", "STICK", "HIT", "SHOOT"];
    const unavailable = (exception, source) => {
      if (exception?.name !== "NotFoundError") reportError("CHARACTER_NAME_COLLECTION_READ_FAILED", {
        component:"game_assets", operation:"read_character_names", exception,
        detail:{source, diagnostic:"character_name_collection_unreadable"},
      });
      return "";
    };
    const read = await boundary(() => navigator.locks.request("asset-storage-io", {mode:"shared"}, async () => {
      let directory;
      try {
        directory = await opfsDirectory(["assets", "memorial", "json", "collection"]);
      } catch (error) {
        unavailable(error, "collection_directory");
        return names.map(() => "");
      }
      const limit = assetPolicy("jsonByteLimit");
      return Promise.all(names.map(async name => {
        try {
          const file = await readDirectoryFile(directory, name + ".json");
          if (!limit.ok || file.size > limit.value) throw new Error("名称ファイルが大きすぎます。");
          return DECODER.decode(await file.arrayBuffer());
        }
        catch (error) { return unavailable(error, name.toLowerCase()); }
      }));
    }));
    if (read.ok) return read.value;
    unavailable(read.exception, "collection_lock");
    return names.map(() => "");
  }
  questReady(id) { return JSON.parse(this.#core.quest_ready(JSON.stringify(id) ?? "null")); }
  questAttackEffect(questId, actorId, ally, display, available = null) {
    return JSON.parse(this.#core.quest_attack_effect(
      questId, actorId, ally, JSON.stringify(display), JSON.stringify(available),
    ));
  }
  questNormalEffects(wave) { return JSON.parse(this.#core.quest_normal_effects(wave)); }
  questVoiceReferences(wave) { return JSON.parse(this.#core.quest_voice_references(wave)); }
  questSkillTiming(skillId) { return JSON.parse(this.#core.quest_skill_timing(skillId)); }
  questSkillVoice(skillId) { return JSON.parse(this.#core.quest_skill_voice(skillId)); }
  gachaReady(kind, id) { return JSON.parse(this.#core.gacha_ready(kind, id)); }
  gachaButtonDraw(code) { return JSON.parse(this.#core.gacha_button_draw(code)); }
  async quoteDraw(kind, id, draws) {
    const marker = this.#published;
    if (!marker) return fail("検証済みの抽選データがありません。");
    const input = JSON.parse(this.#core.gacha_draw_input(kind, id, "null"));
    if (!input.ok) return input;
    const quote = await boundary(() => checkOfflineDrawStorage(input.value.currency, draws));
    if (!quote.ok) return quote;
    if (marker !== this.#published)
      return {...fail("抽選データが更新されました。"), code:"GACHA_QUOTE_CHANGED"};
    return ok({capacity:quote.value, revision:marker.revision, kind, id, draws});
  }
  async saveDraw(kind, id, draws, quote, current = () => true) {
    const marker = this.#published;
    if (!marker) return fail("検証済みの抽選データがありません。");
    if (!quote?.capacity || quote.revision !== marker.revision || quote.kind !== kind ||
        quote.id !== id || quote.draws !== draws)
      return {...fail("確認した抽選条件が変わりました。"), code:"GACHA_QUOTE_CHANGED"};
    const input = JSON.parse(this.#core.gacha_draw_input(kind, id, "null"));
    if (!input.ok) return input;
    const verifyTable = () => {
      if (!current()) throw new Error("ガチャの操作画面が変更されました。");
      if (this.#published !== marker)
        throw Object.assign(new Error("抽選データが更新されました。"), {supportCode:"GACHA_QUOTE_CHANGED"});
    };
    const saved = await boundary(() => saveOfflineDraw({
      currency: input.value.currency,
      draws,
      quote: quote.capacity,
      readPlayerId: () => this.#playerId() ?? "0",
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
  async homeProgress() {
    const collections = await this.#characterCollections();
    return readOfflineHomeProgress(state => JSON.parse(this.#core.home_progress(JSON.stringify(state), collections)));
  }
  offlineItemLabel(id) { return this.#core.offline_item_label(id); }
  questRewardCapacity(id, partyText) {
    return JSON.parse(this.#core.quest_reward_capacity(JSON.stringify(id) ?? "null", partyText));
  }
  async verifyQuestCheckpoint(checkpoint, {restore = false, current = () => true} = {}) {
    const marker = this.#published;
    if (!marker) return {...fail("再開に必要な検証済みゲームデータがありません。"), kind: "missing"};
    const verified = await boundary(async () => {
      const manifest = await readQuestManifest(marker, "checkpoint_manifest_missing");
      if (!manifest.ok) return manifest;
      const plan = JSON.parse(this.#core.quest_checkpoint_inputs(checkpoint, DECODER.decode(manifest.value)));
      if (!plan.ok) return plan;
      if (plan.value.blocked) return {...plan.value.blocked, dataType:"game_assets"};
      const input = await this.#readQuestInputs(marker, plan.value, {resume: true, current});
      if (!input.ok) return input;
      const {quest, metadata} = input.value;
      if (this.#published !== marker) return fail("照合中にゲームデータが更新されました。");
      if (restore) {
        if (!current()) return fail("クエストの再開操作が更新されました。");
        const wave = this.#core.restore_quest_wave(checkpoint, quest, metadata);
        this.#questWaves.set(wave, {marker, quest});
        return ok(wave);
      }
      return JSON.parse(this.#core.verify_quest_resume(checkpoint, quest, metadata));
    });
    return verified.ok ? verified.value : verified;
  }
  async #readQuestInputs(marker, plan, {resume = false, current = () => true} = {}) {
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
        const wave = this.#wasm.quest_checkpoint_wave(quest, plan.wave_index);
        if (await digest(wave) !== plan.wave_digest)
          return corruptData("game_assets", entry.path, "checkpoint_wave_hash_mismatch");
      }
    }
    return ok({quest, metadata});
  }
  #currentWaveInput(wave) {
    const input = this.#questWaves.get(wave);
    return input?.marker === this.#published ? input : null;
  }
  activateQuestClock(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    this.#questClock.attach(wave);
    return ok(null);
  }
  detachQuestClock(wave) { this.#questClock.detach(wave); }
  setQuestForeground(value) { this.#questClock.setForeground(value); }
  resetQuestClock() { this.#questClock.reset(); }
  get questForeground() { return this.#questClock.foreground; }
  tickQuestClock(now) { this.#questClock.tick(now); }
  activeQuestBattleHud() {
    const wave = this.#questClock.wave;
    return wave ? this.#core.quest_battle_hud(wave) : null;
  }
  selectActiveQuestAction(manual) {
    const wave = this.#questClock.wave;
    return wave ? this.selectQuestAction(wave, manual) : ok(null);
  }
  changeActiveQuestOption(option, now) { this.#questClock.changeOption(option, now); }
  async resumeQuestWave(checkpointDigest, current = () => true) {
    return resumeQuestCheckpoint(checkpointDigest,
      checkpoint => this.verifyQuestCheckpoint(checkpoint, {restore: true, current}), current);
  }
  async startQuestWave(questId, readStartInputs, {current = () => true, verifyParty, verifyResources, setStage, beforeAllocation,
    // Unix epoch microseconds = browser wall-clock milliseconds × 1000.
    readClock = () => BigInt(Date.now()) * 1000n} = {}) {
    if (!current()) return fail("クエストの開始操作が更新されました。");
    const acquired = await acquireQuestLease();
    if (!acquired.ok) return acquired;
    const storage = acquired.value;
    const attempt = await boundary(() => this.#startQuestWave(questId, readStartInputs, storage,
      {current, verifyParty, verifyResources, readClock, setStage, beforeAllocation}));
    const started = attempt.ok ? attempt.value : attempt;
    if (started.ok) return ok({wave: started.value, storage});
    const released = await boundary(() => storage.release());
    return released.ok ? started : {...started, questCleanupError:released.error};
  }
  async #startQuestWave(questId, readStartInputs, storage, {current, verifyParty, verifyResources, readClock, setStage, beforeAllocation}) {
    const marker = this.#published;
    if (!marker) return fail("検証済みのQuestデータがありません。");
    const ready = this.questReady(questId);
    if (!ready.ok) return ready;
    const started = await boundary(async () => {
      const active = () => marker === this.#published && current();
      if (!active()) return fail("クエストの開始操作が更新されました。");
      setStage?.("配布済みのクエストデータを検証中", "quest_data_validation");
      const manifest = await readQuestManifest(marker, "quest_manifest_missing");
      if (!manifest.ok) return manifest;
      if (!active()) return fail("クエストの開始操作が更新されました。");
      const plan = JSON.parse(this.#core.initial_quest_inputs(questId, DECODER.decode(manifest.value)));
      if (!plan.ok) return plan;
      const input = await this.#readQuestInputs(marker, plan.value, {current:active});
      if (!input.ok) return input;
      if (!active()) return fail("クエストの開始操作が更新されました。");
      const {quest, metadata} = input.value;
      setStage?.("保存状態と編成を確認中", "quest_start_inputs");
      const recovered = await storage.recoveryState();
      if (!recovered.ok) return recovered;
      if (recovered.value.kind !== "home") return fail("別のQuestの再開または報酬受け取りが必要です。");
      if (!active()) return fail("クエストの開始操作が更新されました。");
      const inputs = await readStartInputs();
      if (!inputs.ok) return inputs;
      if (!active()) return fail("クエストの開始操作が更新されました。");
      const {party_snapshot, party_revision, settings} = inputs.value;
      const party = {schema_version:3, ...party_snapshot, revision:party_revision};
      const capacity = this.questRewardCapacity(questId, JSON.stringify(party));
      if (!capacity.ok) return capacity;
      const verify = async () => {
        const partyCheck = verifyParty ? await verifyParty(party_revision) : ok(null);
        return partyCheck.ok && verifyResources ? verifyResources() : partyCheck;
      };
      if (beforeAllocation) {
        const candidates = JSON.parse(this.#core.quest_admission_resources(questId, JSON.stringify(party_snapshot)));
        if (!candidates.ok) return candidates;
        const prepared = await beforeAllocation(candidates.value, active);
        if (!prepared.ok) return prepared;
      }
      if (marker !== this.#published) return fail(QUEST_DATA_CHANGED);
      if (!active()) return fail("クエストの開始操作が更新されました。");
      setStage?.("全 Wave の配置と開始状態を準備中", "quest_wave_preparation");
      const allocated = await storage.allocateRun(capacity.value, {
        current:active, verify,
      });
      if (!allocated.ok) return allocated;
      if (marker !== this.#published) return fail(QUEST_DATA_CHANGED);
      if (!active()) return fail("クエストの開始操作が更新されました。");
      const epochMicroseconds = readClock();
      const wave = this.#core.prepare_initial_quest_wave(JSON.stringify({
        quest_id: questId, run_id: allocated.value, epoch_microseconds: String(epochMicroseconds),
        auto_mode: settings.auto_mode, speed: settings.speed_multiplier,
        party_snapshot, party_revision, fingerprints: plan.value.fingerprints,
      }), quest, metadata);
      try {
        setStage?.("Wave 1 の再開データを保存・検証中", "quest_checkpoint_save");
        const saved = await this.#saveQuestWave(wave, storage, {marker, quest, verify}, active);
        if (!saved.ok) return saved;
        this.#questWaves.set(wave, {marker, quest});
        return ok(wave);
      } finally {
        if (!this.#questWaves.has(wave)) wave.free();
      }
    });
    return started.ok ? started.value : started;
  }
  async #saveQuestWave(wave, storage, input, current = () => true) {
    const waveDigest = await digest(this.#wasm.quest_checkpoint_wave(input.quest, wave.wave_index()));
    return storage.savePreparedWave(wave, waveDigest, async checkpoint => {
      if (input.marker !== this.#published) return fail(QUEST_DATA_CHANGED);
      if (!current()) return fail("クエストの開始操作が更新されました。");
      if (input.verify) {
        const verifiedParty = await input.verify();
        if (!verifiedParty.ok) return verifiedParty;
      }
      const verified = await this.verifyQuestCheckpoint(checkpoint, {restore: true});
      if (!verified.ok) return verified;
      this.#questWaves.delete(verified.value);
      verified.value.free();
      return ok(null);
    }, current);
  }
  prepareQuestNormalTargets(wave, origin) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#core.prepare_quest_normal_targets(wave, origin));
  }
  applyQuestNormalHit(wave, index) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) return fail("通常攻撃のヒット番号が不正です。");
    return JSON.parse(this.#core.apply_quest_normal_hit(wave, index));
  }
  reserveQuestAllySkill(wave, instanceId) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#core.reserve_quest_ally_skill(wave, instanceId));
  }
  selectQuestAction(wave, manual = null) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    if (!this.#questClock.foreground) return ok(null);
    if (manual !== null) wave.tick_clock(performance.now());
    return JSON.parse(this.#core.select_quest_action(wave, JSON.stringify(manual)));
  }
  questBattleView(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#core.quest_battle_view(wave));
  }
  executeQuestAllySkill(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#core.execute_quest_ally_skill(wave));
  }
  takeQuestAction(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#core.take_quest_action(wave));
  }
  beginQuestStep(wave) {
    if (!this.#questClock.foreground) return ok(null);
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#core.begin_quest_step(wave));
  }
  async advanceQuestWave(wave, storage, onRetired, current = () => true) {
    const input = this.#currentWaveInput(wave);
    if (!input) return fail(QUEST_DATA_CHANGED);
    if (this.#advancingQuestWaves.has(wave)) return fail("QuestのWaveを切り替えています。");
    this.#advancingQuestWaves.add(wave);
    try {
      const advanced = await boundary(async () => {
        if (!wave.awaiting_checkpoint()) {
          const retired = await presentQuestRetirement(this.#pendingQuestRetirements, wave, false, onRetired);
          if (!retired.ok) return retired;
          if (input.marker !== this.#published) return fail(QUEST_DATA_CHANGED);
          if (!current()) return fail("クエストの進行操作が更新されました。");
          this.#core.prepare_next_quest_wave(wave);
        }
        if (!current()) return fail("クエストの進行操作が更新されました。");
        return this.#saveQuestWave(wave, storage, input, current);
      });
      return advanced.ok ? advanced.value : advanced;
    } finally {
      this.#advancingQuestWaves.delete(wave);
    }
  }
  async finalizeQuest(wave, storage, onRetired) {
    const input = this.#currentWaveInput(wave);
    if (!input) return fail(QUEST_DATA_CHANGED);
    if (this.#advancingQuestWaves.has(wave)) return fail("Questの終了処理を実行中です。");
    this.#advancingQuestWaves.add(wave);
    try {
      const retired = await presentQuestRetirement(this.#pendingQuestRetirements, wave, true, onRetired);
      if (!retired.ok) return retired;
      if (input.marker !== this.#published) return fail(QUEST_DATA_CHANGED);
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
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    const identity = JSON.parse(wave.retry_identity());
    if (!identity.ok) return identity;
    const saved = await storage.finalizeDefeat(identity.value,
      checkpoint => JSON.parse(wave.matches_committed_checkpoint(checkpoint)));
    if (saved.ok) this.detachQuestClock(wave);
    return saved;
  }
  async retryQuestWave(wave, storage, current, beforeAllocation) {
    const input = this.#currentWaveInput(wave);
    if (!input) return fail(QUEST_DATA_CHANGED);
    if (this.#advancingQuestWaves.has(wave)) return fail("Questの保存処理を実行中です。");
    this.#advancingQuestWaves.add(wave);
    try {
      const identity = JSON.parse(wave.retry_identity());
      if (!identity.ok) return identity;
      const restored = await this.#saveQuestRetry(storage, identity.value, input.marker, current, beforeAllocation);
      if (restored.ok) {
        this.detachQuestClock(wave);
        this.#questWaves.delete(wave);
      }
      return restored;
    } finally {
      this.#advancingQuestWaves.delete(wave);
    }
  }
  async retrySavedQuest(expectedDigest, current = () => true, beforeAllocation) {
    const expired = () => fail("クエストの再挑戦操作が更新されました。");
    if (!current()) return expired();
    const acquired = await acquireQuestLease();
    if (!acquired.ok) return acquired;
    const storage = acquired.value;
    const attempt = await boundary(async () => {
      if (!current()) return expired();
      const saved = await storage.recoveryState();
      if (!saved.ok) return saved;
      if (saved.value.kind !== "defeat_confirmation" || saved.checkpointDigest !== expectedDigest)
        return fail("再挑戦する保存データが更新されました。");
      if (!current()) return expired();
      return this.#saveQuestRetry(storage, {...saved.value.result, party:saved.value.party},
        this.#published, current, beforeAllocation);
    });
    const retried = attempt.ok ? attempt.value : attempt;
    if (retried.ok) return ok({wave:retried.value, storage});
    const released = await boundary(() => storage.release());
    return released.ok ? retried : {...retried, questCleanupError:released.error};
  }
  async #saveQuestRetry(storage, identity, marker, current = () => true, beforeAllocation) {
    let prepared = null;
    let adopted = false;
    const active = () => current() && marker === this.#published;
    try {
      const {quest_id, party} = identity;
      const capacity = this.questRewardCapacity(quest_id, JSON.stringify(party));
      if (!capacity.ok) return capacity;
      const saved = await storage.retryCheckpoint(identity, capacity.value, async checkpoint => {
        if (marker !== this.#published) return fail(QUEST_DATA_CHANGED);
        if (prepared?.text === checkpoint) return beforeAllocation?.verifyLocked?.() ?? ok(null);
        const restored = await this.verifyQuestCheckpoint(checkpoint, {restore:true});
        if (!restored.ok) return restored;
        const first = prepared === null;
        if (prepared) {
          this.#questWaves.delete(prepared.wave);
          prepared.wave.free();
        }
        prepared = {text: checkpoint, wave: restored.value};
        if (first && beforeAllocation) {
          if (!active()) return fail("クエストの再挑戦操作が更新されました。");
          const resources = await beforeAllocation(undefined, active, prepared.wave, true);
          if (!resources.ok) return resources;
          const verified = await beforeAllocation.verifyLocked?.();
          if (verified && !verified.ok) return verified;
        }
        return ok(null);
      }, active);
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
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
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
  removeEnemyDisplay(saved, key) {
    return JSON.parse(this.#core.remove_enemy_display(saved, JSON.stringify(key)));
  }
  enemyDisplayChoices() { return JSON.parse(this.#core.enemy_display_choices()); }
  activeDisplayModels() { return JSON.parse(this.#displayModels.active()); }
  async loadDisplayModel(id, file, assets, options) {
    return this.#displayModels.load(id, file, assets, options);
  }
  invalidateDisplayModel(id, expected) {
    return this.#displayModels.invalidate(id, expected);
  }
  updateCharacterDisplay(saved, selection, remove = false) {
    return JSON.parse(this.#core.update_character_display(saved, JSON.stringify(selection), this.#displayModels.active(), remove));
  }
  resolveCharacterDisplay(saved, characterId, orientation) {
    return JSON.parse(this.#core.resolve_character_display(saved, JSON.stringify([characterId, orientation]), this.#displayModels.active()));
  }
  characterMovementModel(saved, characterId, orientation) {
    return this.#displayModels.movementModel(this.resolveCharacterDisplay(saved, characterId, orientation));
  }
  enemyMovementModel(saved, questId, enemyId, orientation) {
    return this.#displayModels.movementModel(JSON.parse(this.#core.resolve_enemy_display(saved,
      JSON.stringify([questId, enemyId, orientation]), this.#displayModels.active())));
  }
  async prepareCharacterFallback(staticEntry, options) {
    return this.#characterFallback.prepare(staticEntry, options);
  }

  async needsInitialGameData() {
    if (this.#clientBuild) return this.#published === null;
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

  async readCharacterFallbackImage(options) {
    return this.#characterFallback.readImage(options);
  }

  async prepare({redownload = false, onProgress = () => {}, signal, repairKinds} = {}) {
    if (this.#questClock.wave) return redownload ? deferredGameAssetsSwitch() : this.status;
    if (this.#clientBuild) {
      // A later scan must see any repairs completed by the preceding preparation.
      const prepared = this.#fixedPreparation.then(() => this.#questClock.wave
        ? (redownload ? deferredGameAssetsSwitch() : this.status)
        : this.#prepareBuildData(redownload, onProgress, signal, repairKinds));
      this.#fixedPreparation = prepared;
      return prepared;
    }
    if (!navigator.locks) return fail("ゲームデータの排他保存を利用できません。");
    const result = await withGameAssetsWriter(async () => {
      const prepared = await boundary(() => this.#prepare(redownload, onProgress, signal));
      const status = prepared.ok ? prepared.value : prepared;
      if (!this.#published) this.#core.set_status(JSON.stringify(status));
      return status;
    });
    return result.ok ? result.value : result;
  }
  async #prepareBuildData(redownload, onProgress, signal, repairKinds) {
    const marker = {source:this.#source, build:this.#build, revision:this.#clientBuild.gameAssetsHash,
      clientBuildId:this.#clientBuild.id, materialized:true, unavailable:[]};
    const attempt = await boundary(async () => {
      signal?.throwIfAborted();
      const raw = await readQuestManifest(marker, "missing_saved_file");
      if (!raw.ok) return raw;
      const parsed = parseGameAssetsManifest(this.#wasm, raw.value);
      if (!parsed.ok) return parsed;
      const {text} = parsed.value;
      // Fixed Build Scene files are verified and repaired through the Scene loader.
      const entries = parsed.value.files.filter(entry => entry.kind !== "scene_json");
      const saved = await collectSavedEntries(this.#wasm, null, entries, marker, onProgress);
      if (!saved.ok) return saved;
      const {files} = saved.value;
      const failures = saved.value.failures.map(failure => this.#unreadableFixedFeatures.get(failure.path) ?? failure);
      signal?.throwIfAborted();
      if (redownload && failures.length) {
        const repairs = await withGameAssetsWriter(async () => {
          if (this.#questClock.wave) return deferredGameAssetsSwitch();
          const outcomes = await repairFixedFeatureFiles(this.#wasm, this.#clientBuild,
            {manifest:text, entries, failures, files, onProgress, signal, repairKinds});
          for (const failure of outcomes) {
            if (failure.kind !== "invalid_published_data") continue;
            // Memoize byte or table-shape failures within this immutable Build. Missing references can become resolvable.
            if (failure.diagnostic === "invalid_utf8" ||
                (failure.diagnostic?.startsWith("invalid_gacha") && !failure.diagnostic.includes("unknown CharacterID")))
              this.#unreadableFixedFeatures.set(failure.path, failure);
          }
          return this.#validate(text, files, outcomes, marker, entries.length);
        });
        return repairs.ok ? repairs.value : repairs;
      }
      return this.#validate(text, files, failures, marker, entries.length);
    });
    return attempt.ok ? attempt.value : attempt;
  }
  async stageRevision({source, manifest, sharedAssets}, onProgress = () => {}) {
    const validated = assetPolicy("source", source);
    if (!validated.ok) return validated;
    const result = await withGameAssetsWriter(() =>
      this.#stageCandidate({source:validated.value, manifest, sharedAssets, onProgress, stageOnly:true}));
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
      return await withLocks([QUEST_RUN_LOCK], async () => {
        signal?.throwIfAborted();
        if (await questBlocksDataSwitch()) return deferredGameAssetsSwitch();
        await requireSettledAssetOperations();
        const control = await opfsDirectory(["cache", "game_assets"]);
        const result = await replaceVerifiedAssets(control, marker);
        if (!result.ok) return result;
        this.#adoptCandidate(candidate, {...marker, materialized:true});
        return validated;
      });
    } finally {
      if (this.#core !== candidate) candidate.free();
    }
  }
  async #stageCandidate({source, manifest, sharedAssets, redownload = false, onProgress, signal, stageOnly = false}) {
    const parsed = parseGameAssetsManifest(this.#wasm, manifest);
    if (!parsed.ok) return parsed;
    const {text, files: entries} = parsed.value;
    if (sharedAssets !== undefined) {
      const verified = assetPolicy("sharedDistributionAssets", sharedAssets, entries);
      if (!verified.ok) return invalidPublishedData("game_assets", MANIFEST, verified.error);
    }
    const checkLocalScene = sharedAssets === undefined;
    const revision = await digest(manifest);
    const rejected = GameAssets.#rejectedRevision;
    if (rejected?.revision === revision && rejected.build === this.#build
        && sameAssetSource(rejected.source, source))
      return {...rejected.failure, previousActive: this.#published !== null};
    await requireSettledAssetOperations();
    const stage = await opfsDirectory(stagePath(source, revision), true);
    const previousStage = stageOnly ? await this.#publishedStage() : null;
    const journal = {
      operation_id: await allocateLocalId("operation_id"),
      target_identity: {unit: "game_assets_candidate", source},
      manifest_sha256: revision,
      files: entries,
    };
    const recordStage = status => writeFile(stage, "update-journal.json",
      JSON.stringify({...journal, stage: status}));
    await recordStage("staging");
    const {files, failures, sharedFailure} = await collectStagedEntries(this.#wasm, entries, stage, {
      previousStage, redownload, checkLocalScene, onProgress, signal,
    });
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
        const inspected = await inspectManagedRevision(control, entries);
        if (!inspected.ok) return inspected;
      }
      await writeFile(stage, MANIFEST, manifest);
      if (!failures.length) await recordStage("verified");
      if (stageOnly) return {...result, staged:true, stagedRevision:{source,revision}};
      const marker = {revision, source, build: this.#build, unavailable};
      return await this.#publishCandidate(candidate, result, stage, marker, entries, signal);
    } finally {
      if (this.#core !== candidate) candidate.free();
    }
  }
  #publishCandidate(candidate, result, stage, marker, entries, signal) {
    return withLocks([QUEST_RUN_LOCK], async () => {
      signal?.throwIfAborted();
      const control = await opfsDirectory(["cache", "game_assets"], true);
      const active = await managedAssetMarker(control, "candidate.json");
      // Restoring the same bytes does not change the checkpoint's input fingerprints.
      const sameRevision = sameInventory(active, marker) && active.build === marker.build;
      if (!sameRevision && await questBlocksDataSwitch()) return deferredGameAssetsSwitch();
      await requireSettledAssetOperations();
      const published = await publishVerifiedAssets(control, stage, marker, entries);
      if (!published.ok) return published;
      const total = entries.length;
      // Stored entries = manifest entries − unavailable entries.
      result.publication = {stored: total - marker.unavailable.length, total};
      candidate.set_status(JSON.stringify(result));
      this.#adoptCandidate(candidate, marker);
      return result;
    });
  }
  #adoptCandidate(candidate, marker) {
    const previousCore = this.#core;
    this.#core = candidate;
    this.#published = marker;
    previousCore.free();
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
    const parsed = parseGameAssetsManifest(this.#wasm, raw);
    if (!parsed.ok) return parsed;
    const {text, files: entries} = parsed.value;
    const saved = await collectSavedEntries(this.#wasm, stage, entries, {unavailable, materialized}, onProgress);
    if (!saved.ok) return saved;
    const {files, failures} = saved.value;
    return this.#validate(text, files, failures, {source, revision, build, unavailable, materialized}, entries.length, candidate);
  }
  #validate(manifest, files, failures, marker, total, candidate = this.#core) {
    if (candidate === this.#core && this.#questClock.wave) return this.status;
    const result = JSON.parse(candidate.validate(manifest, JSON.stringify(files)));
    if (result.kind === "corrupt") return this.#catalogFailure(result, marker, failures);
    if (failures.length) result.failures = failures;
    if (marker.materialized) result.publication = {stored:total - failures.length, total};
    candidate.set_status(JSON.stringify(result));
    if (candidate === this.#core) this.#published = marker;
    return result;
  }
  #catalogFailure(result, {source, revision, build}, failures) {
    const duplicate = result.diagnostic === "duplicate_id";
    const independentCsvFailure = duplicate || result.invalidCsv?.length > 0;
    if (failures.length && !independentCsvFailure) return {...failures[0], failures};
    const failure = invalidPublishedData(result.dataType, result.path, result.diagnostic);
    if (duplicate) failure.code = "MASTER_DUPLICATE_ID";
    const outcome = {...result, ...failure,
      commitSha: source.commit_sha, previousActive: this.#published !== null};
    if (failures.length) outcome.failures = [{...outcome}, ...failures];
    else GameAssets.#rejectedRevision = {revision, build, source, failure: outcome};
    return outcome;
  }
}
