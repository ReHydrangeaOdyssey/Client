import {boundary} from "../shared/io.js";
import {OFFLINE_SAVE_CHANNEL} from "../data/offline-store.js";

function renderList(root, title, values, describe) {
  const section = document.createElement("section");
  const heading = document.createElement("h3");
  heading.textContent = title;
  const list = document.createElement("ul");
  for (const value of values) {
    const item = document.createElement("li");
    item.textContent = describe(value);
    list.append(item);
  }
  if (!values.length) {
    const empty = document.createElement("li");
    empty.textContent = "記録はありません。";
    list.append(empty);
  }
  section.append(heading, list);
  root.append(section);
}

function resultText(record, itemLabel) {
  const identity = `Run ${record.quest_run_id}・Quest ${record.quest_id}`;
  if (record.outcome === "defeat") return `${identity}・敗北（Wave ${record.wave_index}）`;
  const state = record.reward_applied !== true ? "未受取"
    : record.reward_receipt_acknowledged === true ? "受取・確認済み" : "受取済み";
  const amount = ({item_id, count}) => `${itemLabel(item_id)} × ${count}`;
  const gold = record.gold_breakdown;
  const details = [
    ...record.fixed_rewards.map(reward => "固定報酬 " + amount(reward)),
    ...record.drops.map(reward => "ドロップ " + amount(reward)),
    ...(record.gold_reward ? [amount(record.gold_reward)] : []),
    ...(gold ? [`Gold内訳（敵 ${gold.enemy}／固定 ${gold.fixed}／ドロップ ${gold.drop}）`] : []),
    ...Object.entries(record.episode_pt_by_character_id ?? {}).map(([id, points]) =>
      `Character ID ${id} Episode Pt ＋${points}`),
    ...(record.recovery_reductions?.items ?? []).map(({item_id, reduction}) =>
      `${itemLabel(item_id)} −${reduction}`),
    ...(record.recovery_reductions?.episode ?? []).map(({character_id, reduction}) =>
      `Character ID ${character_id} Episode Pt −${reduction}`),
  ];
  return [identity, state, ...details].join("・");
}

export function installOfflineHomeView(runtime, {current, navigate, onError}) {
  const panel = document.querySelector("#offline-home-tools");
  const links = new Map([
    ["quest_select", panel.querySelector("[data-home-quest]")],
    ["gacha", panel.querySelector("[data-home-gacha]")],
    ["title", panel.querySelector("[data-return-title]")],
  ]);
  const details = panel.querySelector("details");
  const status = panel.querySelector("[role=status]");
  const content = panel.querySelector("[data-home-progress]");
  let home = false;
  let request = 0;
  let navigating = false;

  async function refresh() {
    if (!home || !current() || !details.open) return;
    const ticket = ++request;
    const assets = runtime.gameAssets;
    const revision = assets.questCatalogRevision;
    content.replaceChildren();
    status.textContent = "保存済みデータを確認しています。";
    const loaded = await boundary(() => assets.homeProgress());
    if (!home || !current() || !details.open || ticket !== request) return;
    if (assets !== runtime.gameAssets || revision !== assets.questCatalogRevision) return refresh();
    const result = loaded.ok ? loaded.value : loaded;
    if (!result.ok) { status.textContent = result.error; return; }
    if (!result.value) { status.textContent = "オフライン経済は未初期化です。"; return; }
    const {balances, episode, history} = result.value;
    status.textContent = "";
    renderList(content, "アイテム残高", balances, entry => `${entry.name}：${entry.amount}`);
    renderList(content, "Episode Pt", episode, entry =>
      `${entry.name ? `${entry.name} / ID ${entry.character_id}` : `Character ID ${entry.character_id}`}：${entry.points}`);
    renderList(content, "クエスト履歴", history, record => resultText(record, id => assets.offlineItemLabel(id)));
  }

  const foreground = () => { if (!document.hidden) void refresh(); };
  document.addEventListener("visibilitychange", foreground);
  const saveChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel(OFFLINE_SAVE_CHANNEL) : null;
  if (saveChannel) saveChannel.onmessage = foreground;
  details.ontoggle = () => {
    if (details.open) return refresh();
    request++;
  };
  for (const [name, button] of links) {
    button.onclick = async () => {
      if (!home || !current() || navigating || button.hidden) return;
      navigating = true;
      for (const link of links.values()) link.disabled = true;
      try {
        const attempt = await boundary(() => navigate(name));
        const result = attempt.ok ? attempt.value : attempt;
        if (home && current() && !result.ok) onError(result.error, result.code ?? "SCENE_ACTION_FAILED", result);
      } finally {
        navigating = false;
        for (const link of links.values()) link.disabled = false;
      }
    };
  }
  return {
    refresh,
    setScene(name, fixedDestinations = new Set()) {
      request++;
      home = name === "home";
      panel.hidden = !home;
      for (const [destination, button] of links) button.hidden = fixedDestinations.has(destination);
      details.open = false;
      content.replaceChildren();
    },
    dispose() {
      this.setScene(null);
      document.removeEventListener("visibilitychange", foreground);
      saveChannel?.close();
      details.ontoggle = null;
      for (const button of links.values()) button.onclick = null;
    },
  };
}
