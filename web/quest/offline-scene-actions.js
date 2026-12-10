import {fail, ok} from "../shared/io.js";

export function createOfflineSceneVisit() {
  let homeVisit = null;
  return {
    getHomeVisit: () => homeVisit,
    installCommit(view, {
      partyView, questSelection, showQuestSelection, clearCandidate, showQuestRecovery,
      rewardView, defeatView, isEnteringDefeatRetry, restoreQuest, verifyQuestResume,
    }) {
      const commitLocalScene = view.onCommit;
      view.onCommit = name => {
        commitLocalScene(name);
        partyView.close();
        questSelection.close();
        homeVisit = name === "home" ? Symbol() : null;
        if (name === "quest_select") showQuestSelection();
        if (name === "edit_quest_formation") void partyView.open();
        clearCandidate();
        showQuestRecovery(null);
        rewardView.show(null);
        if (isEnteringDefeatRetry()) defeatView.panel.hidden = true;
        else defeatView.show(null);
        if (homeVisit) void restoreQuest().then(restored => {
          if (restored) return verifyQuestResume();
        });
      };
    },
  };
}

export function installOfflineSceneActions(runtime, {
  current, enterQuestScene, checkReady, partyView,
  questSelection, receiveRewards, closeResult, retryQuest, drawGacha,
}) {
  runtime.openOfflineQuestSelection = ({sceneOwnsTransition = false} = {}) => {
    if (!current() || (runtime.questBattle && !runtime.questBattle.completed))
      return fail("現在はクエストを選択できません。");
    if (sceneOwnsTransition) return {...ok(null), allowTransition:true};
    return enterQuestScene("quest_select");
  };
  runtime.registerOfflineQuestSelectionAction = (registry, action, handlers = new Map()) => {
    if (typeof action !== "string" || !action || !(handlers instanceof Map) || handlers.has(action))
      return Promise.resolve(fail("クエスト選択のActionを登録できません。"));
    const actions = new Map(handlers);
    actions.set(action, {kind:"button", execute:runtime.openOfflineQuestSelection});
    return runtime.loadBindings(registry, actions);
  };
  runtime.registerOfflineSceneActions = (registry, otherHandlers = new Map()) => {
    const actions = new Map(otherHandlers);
    const displayed = (scene, execute) => context => {
      if (!current() || runtime.active?.scene !== scene)
        return fail("画面が変更されました。");
      return execute(context);
    };
    const sameScene = execute => context => context.sceneOwnsTransition
      ? fail("この操作にはScene遷移を設定できません。") : execute();
    const navigate = name => async ({continueTransition}) => {
      if (!continueTransition) return enterQuestScene(name);
      const ready = await checkReady(name);
      return ready.ok ? continueTransition(name) : ready;
    };
    const handlers = [
      ["start_game", "title", navigate("home")],
      ["open_quest_select", "home", navigate("quest_select")],
      ["save_quest_party", "edit_quest_formation", () => partyView.saveParty(), true],
      ["start_quest", "quest_select", ({continueTransition}) =>
        questSelection.startSelected((questId, revision) => runtime.startOfflineQuest(questId, revision, continueTransition))],
      ["return_home", "quest_select", navigate("home")],
      ["receive_quest_rewards", "result_quest", receiveRewards, true],
      ["close_quest_result", "result_quest", ({continueTransition}) => closeResult(continueTransition)],
      ["retry_quest", "result_quest", ({continueTransition}) => retryQuest(continueTransition)],
      ...["GACHA_RARE_1", "GACHA_RARE_10", "GACHA_NORMAL_1", "GACHA_NORMAL_10"].map(code =>
        [code, "gacha", () => drawGacha(code), true]),
    ];
    for (const [action, scene, execute, staysOnScene] of handlers) {
      if (actions.has(action)) return Promise.resolve(fail("Actionが重複しています: " + action));
      actions.set(action, {kind:"button",scene,sameScene:staysOnScene,
        execute:displayed(scene, staysOnScene ? sameScene(execute) : execute)});
    }
    return runtime.loadBindings(registry, actions);
  };
}
