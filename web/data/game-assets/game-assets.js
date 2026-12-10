import {QuestClock} from "../../quest/battle/quest-clock.js";
import {readCharacterNameCollections} from "./character-name-collections.js";
import {CharacterFallback} from "./character-fallback.js";
import {boundary, digest, fail, ok, assetPolicy, opfsDirectory} from "../../shared/io.js";
import {corruptData} from "../distribution/distribution-errors.js";
import {guardedWrite, generation} from "../storage/offline-store.js";
import {resumeQuestCheckpoint} from "../../quest/storage/quest-storage.js";
import {QUEST_DATA_CHANGED, saveCatalogQuestWave, verifyCatalogQuestCheckpoint} from "../../quest/storage/catalog-quest-inputs.js";
import {retryQuestWave, retrySavedQuest} from "../../quest/storage/quest-retry.js";
import {startCatalogQuestWave} from "../../quest/storage/quest-start.js";
import {abandonDefeatedQuest, advanceQuestWave, finalizeQuest, finalizeQuestDefeat} from "../../quest/storage/quest-wave-transitions.js";
import {readOfflineHomeProgress} from "../../economy/offline-economy.js";
import {quoteCatalogDraw, saveCatalogDraw} from "../../economy/gacha-session.js";
import {DisplayModelSessions} from "../../quest/display-settings/display-model-sessions.js";
import {recoverManagedRevision} from "../managed-assets/managed-asset-publication.js";
import {DECODER, MANIFEST, collectSavedEntries, parseGameAssetsManifest, readFile, readVerifiedCatalogManifest, stagePath} from "./game-assets-files.js";
import {activateStagedRevision, deferredGameAssetsSwitch, publishCatalogCandidate} from "./game-assets-activation.js";
import {stageCatalogCandidate} from "./game-assets-staging.js";
import {describeCatalogFailure, validateCatalog} from "./game-assets-catalog-validation.js";
import {repairFixedFeatureFiles} from "./game-assets-fixed-repair.js";

import {expectedManifest, sameAssetSource} from "./asset-source.js";


function withGameAssetsWriter(write) {
  return boundary(async () => guardedWrite(await generation(),
    () => navigator.locks.request("reorsg-game-assets", {mode: "exclusive"}, write)));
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
    return JSON.parse(this.#core.party_character_abilities(await readCharacterNameCollections()));
  }
  async characterChoices() {
    return JSON.parse(this.#core.character_choices(await readCharacterNameCollections()));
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
  quoteDraw(kind, id, draws) {
    return quoteCatalogDraw(() => ({core:this.#core, marker:this.#published}), kind, id, draws);
  }
  saveDraw(kind, id, draws, quote, current = () => true) {
    return saveCatalogDraw(() => ({core:this.#core, marker:this.#published}),
      () => this.#playerId(), kind, id, draws, quote, current);
  }
  initialEconomyState() { return JSON.parse(this.#core.initial_economy_state()); }
  itemBalances(state) { return JSON.parse(this.#core.item_balances(JSON.stringify(state))); }
  async homeProgress() {
    const collections = await readCharacterNameCollections();
    return readOfflineHomeProgress(state => JSON.parse(this.#core.home_progress(JSON.stringify(state), collections)));
  }
  offlineItemLabel(id) { return this.#core.offline_item_label(id); }
  questRewardCapacity(id, partyText) {
    return JSON.parse(this.#core.quest_reward_capacity(JSON.stringify(id) ?? "null", partyText));
  }
  verifyQuestCheckpoint(checkpoint, options) {
    return verifyCatalogQuestCheckpoint(this.#wasm, () => ({core:this.#core, marker:this.#published}),
      (wave, input) => this.#questWaves.set(wave, input), checkpoint, options);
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
  startQuestWave(questId, readStartInputs, options) {
    return startCatalogQuestWave({
      wasm:this.#wasm,
      readCatalog:() => ({core:this.#core, marker:this.#published}),
      questReady:id => this.questReady(id),
      questRewardCapacity:(id, party) => this.questRewardCapacity(id, party),
      saveWave:(wave, storage, input, current) => this.#saveQuestWave(wave, storage, input, current),
      waves:this.#questWaves,
    }, questId, readStartInputs, options);
  }
  #saveQuestWave(wave, storage, input, current = () => true) {
    return saveCatalogQuestWave(this.#wasm, this.#questStorageContext(), wave, storage, input, current);
  }
  prepareQuestNormalTargets(wave, origin) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#core.prepare_quest_normal_targets(wave, origin));
  }
  applyQuestNormalHit(wave, index) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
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
  #questStorageContext() {
    return {
      readWaveInput:wave => this.#currentWaveInput(wave),
      readCatalog:() => ({core:this.#core, marker:this.#published}),
      savingWaves:this.#advancingQuestWaves,
      retirements:this.#pendingQuestRetirements,
      saveWave:(wave, storage, input, current) => this.#saveQuestWave(wave, storage, input, current),
      detachClock:wave => this.detachQuestClock(wave),
      readMarker:() => this.#published,
      questRewardCapacity:(id, party) => this.questRewardCapacity(id, party),
      verifyQuestCheckpoint:(checkpoint, options) => this.verifyQuestCheckpoint(checkpoint, options),
      forgetWave:wave => this.#questWaves.delete(wave),
    };
  }
  advanceQuestWave(wave, storage, onRetired, current) {
    return advanceQuestWave(this.#questStorageContext(), wave, storage, onRetired, current);
  }
  finalizeQuest(wave, storage, onRetired) {
    return finalizeQuest(this.#questStorageContext(), wave, storage, onRetired);
  }
  finalizeQuestDefeat(wave, storage) {
    return finalizeQuestDefeat(this.#questStorageContext(), wave, storage);
  }
  retryQuestWave(wave, storage, current, beforeAllocation) {
    return retryQuestWave(this.#questStorageContext(), wave, storage, current, beforeAllocation);
  }
  retrySavedQuest(expectedDigest, current, beforeAllocation) {
    return retrySavedQuest(this.#questStorageContext(), expectedDigest, current, beforeAllocation);
  }
  abandonDefeatedQuest(wave, storage) {
    return abandonDefeatedQuest(this.#questStorageContext(), wave, storage);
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
      const raw = await readVerifiedCatalogManifest(marker, "missing_saved_file");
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
  #activateStagedRevision(onProgress, signal) {
    return activateStagedRevision({
      wasm:this.#wasm,
      source:this.#source,
      manifest:this.#metadata?.manifest,
      build:this.#build,
      readPublished:() => this.#published,
      readStage:(...args) => this.#readStage(...args),
      adoptCandidate:(candidate, marker) => this.#adoptCandidate(candidate, marker),
      isActiveCatalog:candidate => this.#core === candidate,
    }, onProgress, signal);
  }
  #stageCandidate(options) {
    return stageCatalogCandidate({
      wasm:this.#wasm,
      build:this.#build,
      readRejectedRevision:() => GameAssets.#rejectedRevision,
      rejectRevision:failure => { GameAssets.#rejectedRevision = failure; },
      readPublished:() => this.#published,
      readPublishedStage:() => this.#publishedStage(),
      catalogFailure:(...args) => this.#catalogFailure(...args),
      publishCandidate:(...args) => publishCatalogCandidate((candidate, marker) => this.#adoptCandidate(candidate, marker), ...args),
      isActiveCatalog:candidate => this.#core === candidate,
    }, options);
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
    const result = validateCatalog(candidate, manifest, files, failures);
    if (result.kind === "corrupt") return this.#catalogFailure(result, marker, failures);
    if (marker.materialized) result.publication = {stored:total - failures.length, total};
    candidate.set_status(JSON.stringify(result));
    if (candidate === this.#core) this.#published = marker;
    return result;
  }
  #catalogFailure(result, {source, revision, build}, failures) {
    const {outcome, rejectRevision} = describeCatalogFailure(result, source.commit_sha, failures,
      this.#published !== null);
    if (rejectRevision) GameAssets.#rejectedRevision = {revision, build, source, failure:outcome};
    return outcome;
  }
}
