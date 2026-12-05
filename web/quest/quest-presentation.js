import {rustCore} from "../shared/rust-core.js";

export function formationPosition(...args) {
  return JSON.parse(rustCore().quest_geometry("formationPosition", JSON.stringify(args)));
}
export function viewOffset(...args) {
  return JSON.parse(rustCore().quest_geometry("viewOffset", JSON.stringify(args)));
}

export class QuestPresentation {
  #core = new (rustCore().QuestPresentationCore)();
  get camera() { return JSON.parse(this.#core.camera()); }
  project(...args) { return JSON.parse(this.#core.call("project", JSON.stringify(args))); }
  unproject(...args) { return JSON.parse(this.#core.call("unproject", JSON.stringify(args))); }
  setForeground(...args) { JSON.parse(this.#core.call("setForeground", JSON.stringify(args))); }
  advance(...args) { return JSON.parse(this.#core.call("advance", JSON.stringify(args))); }
  changeSpeed(...args) { return JSON.parse(this.#core.call("changeSpeed", JSON.stringify(args))); }
  zoom(...args) { return JSON.parse(this.#core.call("zoom", JSON.stringify(args))); }
  attackZoom(...args) { return JSON.parse(this.#core.call("attackZoom", JSON.stringify(args))); }
  damageShake(...args) { return JSON.parse(this.#core.call("damageShake", JSON.stringify(args))); }
  returnCamera(...args) { return JSON.parse(this.#core.call("returnCamera", JSON.stringify(args))); }
  resetCamera(...args) { JSON.parse(this.#core.call("resetCamera", JSON.stringify(args))); }
  shake(...args) { return JSON.parse(this.#core.call("shake", JSON.stringify(args))); }
  addCharacter(...args) { return JSON.parse(this.#core.call("addCharacter", JSON.stringify(args))); }
  beginRequest(...args) { return JSON.parse(this.#core.call("beginRequest", JSON.stringify(args))); }
  jump(...args) { return JSON.parse(this.#core.call("jump", JSON.stringify(args))); }
  run(...args) { return JSON.parse(this.#core.call("run", JSON.stringify(args))); }
  character(...args) { return JSON.parse(this.#core.call("character", JSON.stringify(args))); }
  motionCommand(...args) { return JSON.parse(this.#core.call("motionCommand", JSON.stringify(args))); }
  hitCharacter(...args) { return JSON.parse(this.#core.call("hitCharacter", JSON.stringify(args))); }
  drawOrder(...args) { return JSON.parse(this.#core.call("drawOrder", JSON.stringify(args))); }
  setHome(...args) { return JSON.parse(this.#core.call("setHome", JSON.stringify(args))); }
  beginAttack(...args) { return JSON.parse(this.#core.call("beginAttack", JSON.stringify(args))); }
  normalAttackVoice(...args) { return JSON.parse(this.#core.call("normalAttackVoice", JSON.stringify(args))); }
  voiceEvent(method,...args) { return JSON.parse(this.#core.call(method, JSON.stringify(args))); }
  cancel(...args) { return JSON.parse(this.#core.call("cancel", JSON.stringify(args))); }
  movementEvent(...args) { return JSON.parse(this.#core.call("movementEvent", JSON.stringify(args))); }
  missingAttackMovement(...args) { return JSON.parse(this.#core.call("missingAttackMovement", JSON.stringify(args))); }
  async loadMovement(assets, {id, request, name, serial = null, model}) {
    const current = () => JSON.parse(this.#core.call("movementCurrent",
      JSON.stringify([id, request, name, serial]))).value === true;
    if (!current()) return null;
    if (model) {
      try {
        const animation = await assets.animation({file: model.file, armatureName: model.armatureName, key: name});
        if (current()) return animation;
        animation.dispose();
        return null;
      } catch (error) {
        if (!current()) return null;
        if (!["MissingMovementError", "NotFoundError"].includes(error.name) &&
            error.cause?.name !== "NotFoundError") throw error;
      }
    }
    if (serial === null) this.missingAttackMovement(id, request, name);
    else this.motionCommand(id, request, "missingMovement", {serial, name});
    return null;
  }
  continueAttack(...args) { return JSON.parse(this.#core.call("continueAttack", JSON.stringify(args))); }
  scheduleDamage(...args) { return JSON.parse(this.#core.call("scheduleDamage", JSON.stringify(args))); }
  takeDamage(...args) { return JSON.parse(this.#core.call("takeDamage", JSON.stringify(args))); }
  clear(...args) { JSON.parse(this.#core.call("clear", JSON.stringify(args))); }
}
