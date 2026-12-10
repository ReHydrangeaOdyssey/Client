export function decodeScene(wasm, bytes, name, {fatal = false} = {}) {
  const text = new TextDecoder("utf-8", {fatal}).decode(bytes);
  return JSON.parse(wasm.validate_scene(text, name));
}

export function validateSceneIndex(wasm, index) {
  const core = new wasm.SceneRuntimeCore();
  try {
    return JSON.parse(core.call("setIndex", JSON.stringify([index])));
  } finally {
    core.free();
  }
}
