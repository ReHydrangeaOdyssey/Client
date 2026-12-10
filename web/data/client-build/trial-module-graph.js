import {cacheFile} from "../distribution/distribution-files.js";

const decoder = new TextDecoder("utf-8", {fatal:true});
const prefix = "reorsg-trial/";
// Client modules use static relative imports and re-exports. Runtime fetches are unavailable in the trial frame.
const staticImports = /(^[ \t]*(?:import[ \t]*(?:(?:[\w$*, \t]*\{[^}]*\}|[\w$*, \t]+)[\s]+from[ \t]*)?|export[ \t]+(?:\{[^}]*\}|\*(?:[ \t]+as[ \t]+[\w$]+)?)[\s]+from[ \t]*))(["'])([^"'\r\n]+)\2/gm;

export async function collectTrialModules(roots, readSource) {
  const pending = new Set(roots);
  const modules = new Map();
  for (const path of pending) {
    const {code, imports} = rewriteTrialImports(path, await readSource(path));
    for (const dependency of imports) pending.add(dependency);
    modules.set(prefix + path, code);
  }
  return [...modules];
}

export function rewriteTrialImports(path, source) {
  const imports = new Set();
  const code = source.replace(staticImports, (_full, beginning, quote, specifier) => {
    if (!/^\.{1,2}\/[a-zA-Z0-9_./-]+\.js$/.test(specifier))
      throw new Error("Unsupported import in the trial module graph: " + path);
    const root = "https://trial.invalid/";
    const target = new URL(specifier, root + path);
    const dependency = target.pathname.slice(1);
    if (target.origin !== root.slice(0, -1) || !dependency)
      throw new Error("Unsafe relative import in the trial module graph: " + path);
    imports.add(dependency);
    return beginning + quote + prefix + dependency + quote;
  });
  return {code, imports};
}

export function loadTrialModules(cache, files, scope) {
  return collectTrialModules(["scene/trial-scene-renderer.js", "pkg/reorsg_client.js"], async path =>
    decoder.decode(await cacheFile(cache, files.get(path), scope)));
}
