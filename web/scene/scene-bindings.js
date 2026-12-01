import {fail, ok} from "../shared/io.js";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function resolveBindings(registry, scenes, index, handlers) {
  if (!object(registry) || !(handlers instanceof Map) || !(scenes instanceof Map)
      || !(index instanceof Map)) return fail("不正なAction対応表です");
  const bindings = new Map();
  for (const [key, entries] of Object.entries(registry)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 1 || String(id) !== key || !object(entries))
      return fail("不正なSceneIDまたはAction対応表です");
    const name = [...index].find(([, value]) => value === id)?.[0];
    const scene = scenes.get(name);
    if (!scene || scene.scene !== name) return fail("Action対応表のSceneがありません");
    for (const [name, entry] of Object.entries(entries)) {
      if (!object(entry) || Object.keys(entry).length !== 1 || typeof entry.action !== "string")
        return fail("Actionの葉はaction文字列だけを指定してください");
      const kinds = ["button", "toggle button"].filter(kind => Object.hasOwn(scene.assets.ui[kind], name));
      const handler = handlers.get(entry.action);
      if (kinds.length !== 1 || !handler || handler.kind !== kinds[0] || typeof handler.execute !== "function")
        return fail("ActionのUI参照・種別・Controllerが未結線です");
      bindings.set(key + "/ui." + kinds[0] + "." + name, handler.execute);
    }
  }
  return ok(bindings);
}
