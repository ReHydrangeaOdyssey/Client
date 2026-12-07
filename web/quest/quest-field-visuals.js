import {boundary, fail, ok} from "../shared/io.js";
import {readCharacterMovementModel} from "./character-display-settings.js";
import {readEnemyMovementModel} from "./enemy-display-settings.js";

export class QuestFieldVisuals {
  #actors = [];
  #visuals = new Map();
  #fallback = null;
  #closed = false;
  #mounted = false;

  constructor(view, scene, presentation, gameAssets, layout, fallbackNode, allyOrientation) {
    this.view = view;
    this.scene = scene;
    this.presentation = presentation;
    this.gameAssets = gameAssets;
    this.layout = layout;
    this.fallbackNode = fallbackNode;
    this.allyOrientation = allyOrientation;
  }

  async prepare(questId, wave, current) {
    const prepared = await boundary(async () => {
      const actors = JSON.parse(wave.presentation_roster()).map(actor => ({...actor,state:0}));
      for (const actor of actors) {
        if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
        const shown = this.presentation.character(actor.instance_id);
        if (!shown.ok) throw new Error(shown.error);
        if (shown.value.display.visible) await this.#load(questId, actor, shown.value.display.name, current);
      }
      if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
      this.#actors = actors;
      return null;
    });
    if (!prepared.ok) this.destroy();
    return prepared.ok ? ok(this) : prepared;
  }

  async #load(questId, actor, name, current) {
    const resolved = await boundary(() => {
      if (!actor.ally) return readEnemyMovementModel(this.gameAssets, questId, actor.id, "left");
      const orientation = this.allyOrientation?.(actor);
      return orientation === "left" || orientation === "right"
        ? readCharacterMovementModel(this.gameAssets, actor.id, orientation)
        : ok(null);
    });
    if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
    const model = resolved.ok && resolved.value.ok ? resolved.value.value : null;
    const animation = model ? await boundary(() => this.view.assets.animation({...model,key:name})) : null;
    if (animation?.ok) {
      if (!current() || this.#closed) {
        animation.value.dispose();
        throw new Error("Questの描画先が更新されました。");
      }
      this.#visuals.set(actor.instance_id, animation.value);
      return;
    }
    if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
    if (!this.#fallback) {
      const image = await this.gameAssets.readCharacterFallbackImage();
      if (!image.ok) throw new Error(image.error);
      if (!current() || this.#closed) {
        image.value.close();
        throw new Error("Questの描画先が更新されました。");
      }
      this.#fallback = image.value;
    }
    this.#visuals.set(actor.instance_id, this.fallbackNode(this.#fallback, actor));
  }

  render(seconds) {
    if (this.#closed) return fail("Questの描画先が更新されました。");
    const rendered = this.presentation.renderField(this.view, this.scene, this.#actors, this.layout, id => {
      const resource = this.#visuals.get(id);
      if (!resource) return [];
      return resource.evaluate ? resource.evaluate(seconds).nodes : [resource];
    });
    if (rendered.ok) this.#mounted = true;
    return rendered;
  }

  destroy() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#mounted && this.view.current === this.scene) this.view.setQuestField(this.scene, this.layout.layer, []);
    for (const resource of this.#visuals.values()) {
      if (!resource.dispose) continue;
      for (const image of resource.images) this.view.renderer.release(image);
      resource.dispose();
    }
    if (this.#fallback) {
      this.view.renderer.release(this.#fallback);
      this.#fallback.close();
      this.#fallback = null;
    }
    this.#visuals.clear();
  }
}
