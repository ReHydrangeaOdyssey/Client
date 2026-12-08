import {boundary, fail} from "../shared/io.js";

function options(select, choices, selected, empty) {
  const document = select.ownerDocument;
  const values = [[empty.value, empty.label], ...choices];
  select.replaceChildren(...values.map(([id, name]) => {
    const option = document.createElement("option");
    option.value = String(id);
    option.textContent = name;
    return option;
  }));
  select.value = String(selected ?? empty.value);
  if (select.selectedIndex < 0) select.selectedIndex = 0;
}

export class QuestPartyView {
  #edit = null;
  #rows = [];

  constructor(panel, storage, sources, onSaved) {
    this.panel = panel;
    this.storage = storage;
    this.sources = sources;
    this.onSaved = onSaved;
    this.formation = panel.querySelector("select");
    this.members = panel.querySelector("[data-party-members]");
    this.status = panel.querySelector("[role=status]");
    this.save = panel.querySelector("[data-party-save]");
    this.replace = panel.querySelector("[data-party-replace]");
    this.formation.onchange = () => this.#renderRows(this.#snapshot().members);
    this.save.onclick = () => this.saveParty();
    this.replace.onclick = () => this.open(true);
    panel.querySelector("[data-party-cancel]").onclick = () => this.close();
  }

  get editing() { return this.#edit !== null; }

  async open(replace = false) {
    const edit = {};
    this.#edit = edit;
    this.panel.hidden = false;
    this.formation.disabled = this.save.disabled = true;
    this.replace.hidden = true;
    this.members.replaceChildren();
    this.status.textContent = "";
    const loaded = await boundary(() => this.sources());
    const catalog = loaded.ok ? loaded.value : loaded;
    if (this.#edit !== edit) return fail("編成の編集画面が変わりました。");
    const opened = catalog.ok ? replace ? await this.storage.beginUnsupportedPartyEdit()
      : await this.storage.beginEdit() : catalog;
    if (this.#edit !== edit) return fail("編成の編集画面が変わりました。");
    if (!opened.ok) {
      this.status.textContent = opened.error;
      this.replace.hidden = opened.code !== "QUEST_PARTY_SCHEMA_UNSUPPORTED";
      return opened;
    }
    Object.assign(edit, catalog.value, {replace, token:replace ? opened.value : opened.value.token});
    const party = replace ? null : opened.value.party;
    options(this.formation, edit.formations.map(item => [item.formation_id, item.name]),
      party?.formation_id, {value:"",label:"陣形を選択"});
    this.formation.disabled = false;
    this.#renderRows(party?.members ?? []);
    return opened;
  }

  #renderRows(members) {
    const {formations, characters, abilities} = this.#edit;
    const position = formations.find(item => String(item.formation_id) === this.formation.value);
    const document = this.members.ownerDocument;
    this.#rows = (position?.positions ?? []).map(positionNo => {
      const previous = members.find(member => member.position_no === positionNo);
      const row = document.createElement("fieldset");
      const legend = document.createElement("legend");
      legend.textContent = `位置 ${positionNo}`;
      row.append(legend);
      const field = title => {
        const label = document.createElement("label");
        label.textContent = title + " ";
        const select = document.createElement("select");
        label.append(select);
        row.append(label);
        return select;
      };
      const character = field("キャラクター");
      const equipment = [field("Ability 1"), field("Ability 2")];
      options(character, characters.map(item => [item.character_id, item.label]),
        previous?.character_id, {value:"",label:"配置なし"});
      const refresh = selected => {
        const actor = characters.find(item => String(item.character_id) === character.value);
        const compatible = abilities.filter(item => actor && item.ability_id !== 0 &&
          item.allowed_attributes.includes(actor.attribute)).map(item => [item.ability_id,item.name]);
        equipment.forEach((select, index) => {
          options(select, compatible, selected?.[index], {value:0,label:"未装備"});
          select.disabled = !actor;
        });
      };
      character.onchange = () => refresh(equipment.map(select => select.value));
      refresh(previous?.ability_ids);
      return {row, position_no:positionNo, character, equipment};
    });
    this.members.replaceChildren(...this.#rows.map(item => item.row));
    this.save.disabled = !position;
  }

  #snapshot() {
    return {formation_id:Number(this.formation.value),
      members:this.#rows.filter(item => item.character.value !== "").map(item => ({
        character_id:Number(item.character.value),position_no:item.position_no,
        ability_ids:item.equipment.map(select => Number(select.value)),
      }))};
  }

  async saveParty() {
    const edit = this.#edit;
    if (!edit?.token || this.save.disabled) return fail("保存する編成を選んでください。");
    const snapshot = this.#snapshot();
    this.save.disabled = this.formation.disabled = this.members.disabled = true;
    const result = await boundary(() => edit.replace
      ? this.storage.saveUnsupportedPartyEdit(snapshot, edit.token)
      : this.storage.save(snapshot, edit.token));
    const saved = result.ok ? result.value : result;
    if (saved.ok) this.onSaved(saved);
    if (this.#edit !== edit) return saved;
    if (saved.ok) this.close();
    else {
      this.status.textContent = saved.error;
      this.save.disabled = this.formation.disabled = this.members.disabled = false;
    }
    return saved;
  }

  close() {
    this.#edit = null;
    this.#rows = [];
    this.panel.hidden = true;
    this.members.disabled = false;
    this.members.replaceChildren();
  }
}
