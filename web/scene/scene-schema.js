export function decodeScene(wasm, bytes, name, {fatal = false} = {}) {
  const text = new TextDecoder("utf-8", {fatal}).decode(bytes);
  return JSON.parse(wasm.validate_scene(text, name));
}

export function decodeCriticalSceneBindings(wasm, bytes, name) {
  const text = new TextDecoder("utf-8").decode(bytes);
  return JSON.parse(wasm.validate_scene_critical_bindings(text, name));
}

export function setSceneIndex(core, index) {
  return JSON.parse(core.call("setIndex", JSON.stringify([index])));
}
