const panelNames = {0: "通常", 1: "ゲージ＋50", 5: "攻撃×1.5", 6: "攻撃×2"};

export class QuestBattleHud {
  #previous = null;
  #speed = 1;

  constructor(panel, changeOption) {
    this.panel = panel;
    this.wave = panel.querySelector("#quest-battle-wave");
    this.combo = panel.querySelector("#quest-battle-combo");
    this.queue = panel.querySelector("#quest-battle-queue");
    this.panels = panel.querySelector("#quest-battle-panels");
    this.auto = panel.querySelector("#quest-battle-auto");
    this.speed = panel.querySelector("#quest-battle-speed");
    this.auto.onclick = () => changeOption("auto");
    this.speed.onclick = () => changeOption("speed");
  }

  render(serialized) {
    if (serialized === this.#previous) return this.#speed;
    this.#previous = serialized;
    this.panel.hidden = serialized === null;
    if (serialized === null) {
      this.#speed = 1;
      return this.#speed;
    }
    const battle = JSON.parse(serialized);
    this.#speed = battle.speed_multiplier;
    this.wave.textContent = `Wave ${battle.wave_index}/${battle.wave_count}`;
    this.combo.textContent = `コンボ ${battle.ally_hit_combo}`;
    const turns = battle.normal_sides.map(ally => ally ? "味方" : "敵").join(" → ");
    this.queue.textContent = `通常行動 ${turns || "なし"}　Skill 予約 ${battle.reserved_skills}件`;
    this.panels.textContent = battle.panels.map(panel => panelNames[panel]).join(" ／ ");
    this.auto.setAttribute("aria-pressed", String(battle.auto_mode === "auto"));
    this.auto.disabled = this.speed.disabled = !battle.accepts_input;
    this.speed.textContent = `速度 ${this.#speed}倍`;
    return this.#speed;
  }

  destroy() {
    this.render(null);
    this.auto.onclick = this.speed.onclick = null;
  }
}
