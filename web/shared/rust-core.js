let core = null;

export function setRustCore(value) { core = value; }

export function rustCore() {
  if (!core) throw new Error("Rust/WASM core must be initialized before creating browser adapters");
  return core;
}
