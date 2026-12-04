import {corruptData} from "./data-validation.js";
import {withLocks} from "./offline-store.js";
import {boundary, digest, fail, fetchBytes, assetPolicy, ok, opfsDirectory, readBoundedBody, writeFile} from "../shared/io.js";

async function verifiedBytes(body, entry, kind) {
  if (body.size !== entry.size_bytes) return corruptData(kind, entry.path, "size_mismatch");
  const bytes = await body.arrayBuffer();
  if (await digest(bytes) !== entry.sha256) return corruptData(kind, entry.path, "hash_mismatch");
  return ok(bytes);
}

export async function readVerifiedScene(cache, files, baseUrl, name) {
  const path = "assets/scene/" + name + ".json";
  const entry = files.find(file => file.path === path);
  if (!entry) return corruptData("scene", path, "unlisted_scene");
  const response = await cache.match(new URL("./" + path, baseUrl));
  if (!response) return corruptData("scene", path, "missing_file");
  return verifiedBytes(await response.blob(), entry, "scene");
}

export async function prepareDistribution({networkOnly = false, clientBuildId = null, validateCandidate, onProgress = () => {}} = {}) {
  const result=await boundary(()=>withLocks(["reorsg-data-write"],()=>prepare({networkOnly,clientBuildId,validateCandidate,onProgress})));
  return result.ok?result.value:result;
}
async function prepare({networkOnly,clientBuildId,validateCandidate,onProgress}) {
  onProgress("配布目録を確認中", 0, null);
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const baseUrl = location.href;
  const control = await caches.open("reorsg-active");
  const activeUrl = new URL("./active", baseUrl);
  const active = await control.match(activeUrl);
  const activeName = active ? await active.text() : null;
  if (activeName !== null && !/^reorsg-static-[a-f0-9]{64}$/.test(activeName))
    return corruptData("manifest", "distribution.json", "invalid_active_reference");
  const reuseActive = activeName !== null && !networkOnly;
  let downloaded;
  let savedManifestHash;
  if (reuseActive) {
    const activeCache = await caches.open(activeName);
    const saved = await activeCache.match(new URL("./distribution.json", baseUrl));
    if (!saved) return corruptData("manifest", "distribution.json", "missing_cached_file");
    savedManifestHash = saved.headers.get("X-ReORSG-Manifest-SHA256");
    downloaded = await readBoundedBody(saved, limit.value);
  } else {
    downloaded = await fetchBytes("distribution.json", {networkOnly, limit: limit.value});
  }
  if (downloaded.diagnostic === "size_mismatch")
    return corruptData("manifest", "distribution.json", "json_size_limit_exceeded");
  if (!downloaded.ok) return downloaded;
  const manifestHash = await digest(downloaded.value);
  if (reuseActive && savedManifestHash !== manifestHash)
    return corruptData("manifest", "distribution.json", "raw_manifest_hash_mismatch");
  const parsed = await boundary(() => new TextDecoder("utf-8", {fatal: true}).decode(downloaded.value));
  if (!parsed.ok) return corruptData("manifest", "distribution.json", "invalid_json");
  const planned = assetPolicy("manifest", parsed.value);
  if (!planned.ok) return corruptData("manifest", "distribution.json", planned.error);
  const manifest = JSON.parse(parsed.value);
  if (planned.value.invalid_path) return corruptData("manifest", planned.value.invalid_path, "unmanaged_asset_path");
  const calculated = await boundary(() => digest(new TextEncoder().encode(JSON.stringify(manifest.files))));
  if (!calculated.ok || calculated.value !== manifest.version) return corruptData("manifest", "distribution.json", "hash_mismatch");
  const result = await boundary(async () => {
    if (activeName !== null && activeName !== "reorsg-static-" + manifest.version)
      return fail("異なるVersionへの更新は未対応です。現在の保存データを保持しました。");
    const cache = await caches.open("reorsg-static-" + manifest.version);
    const readScene = name => readVerifiedScene(cache, manifest.files, baseUrl, name);
    const journalUrl = new URL("./static-update-journal", baseUrl);
    const journal = reuseActive ? null : {
      operation_id: crypto.randomUUID(),
      target_identity: {unit: "client", version: manifest.version},
      base_active_revision: activeName,
      manifest_sha256: manifestHash,
      files: manifest.files,
    };
    const recordStage = stage => control.put(journalUrl, Response.json({...journal, stage}));
    if (!reuseActive) await recordStage("staging");
    const stagingName = "reorsg-staging-" + manifestHash;
    const stagingCache = reuseActive ? null : await caches.open(stagingName);
    const staged = new Map();
    const task = reuseActive ? "保存済み配布ファイルを検証中" : "配布ファイルを取得・検証中";
    onProgress(task, 0, manifest.files.length);
    for (const entry of manifest.files) {
      const url = new URL("./" + entry.path, baseUrl);
      let bytes;
      if (reuseActive) {
        const cached = await cache.match(url);
        if (!cached) return corruptData("static", entry.path, "missing_cached_file");
        bytes = await verifiedBytes(await cached.blob(), entry, "static");
      } else {
        const cached = networkOnly ? null : await stagingCache.match(url);
        if (cached) bytes = await verifiedBytes(await cached.blob(), entry, "static");
        if (!bytes?.ok) {
          bytes = await fetchBytes(entry.path, {networkOnly, limit: entry.size_bytes});
          if (bytes.diagnostic === "size_mismatch") return corruptData("static", entry.path, bytes.diagnostic);
          if (!bytes.ok) return bytes;
          if (bytes.value.byteLength !== entry.size_bytes || await digest(bytes.value) !== entry.sha256)
            return corruptData("static", entry.path, "size_or_hash_mismatch");
          await stagingCache.put(url, new Response(bytes.value));
        }
      }
      if (!bytes.ok) return bytes;
      staged.set(entry.path, bytes.value);
      onProgress(task, staged.size, manifest.files.length);
    }
    if (typeof validateCandidate !== "function") return fail("Candidate schema validator is required");
    const validated = await validateCandidate(staged);
    if (!validated.ok) return validated;
    const readJson = path => JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(staged.get(path)));
    const staticPath = "static_manifest.json";
    if (clientBuildId !== null || staged.has(staticPath)) {
      if (!staged.has(staticPath)) return corruptData("manifest", staticPath, "missing_file");
      const raw = new TextDecoder("utf-8", {fatal: true}).decode(staged.get(staticPath));
      const checked = assetPolicy("staticManifestV2", raw);
      if (!checked.ok) return corruptData("manifest", staticPath, checked.error);
      if (String(checked.value.client_build_id) !== clientBuildId)
        return corruptData("manifest", staticPath, "client_build_id_mismatch");
      const files = JSON.parse(raw).files;
      const expected = new Map(manifest.files.filter(entry => entry.path !== staticPath)
        .map(entry => ["./" + entry.path, entry]));
      if (files.length !== expected.size || files.some(entry =>
        expected.get(entry.path)?.sha256 !== entry.sha256 ||
        expected.get(entry.path)?.size_bytes !== entry.size_bytes))
        return corruptData("manifest", staticPath, "file_set_mismatch");
    }
    const runtimeConfig = readJson("runtime_config.json");
    const sceneIndex = readJson("assets/scene/scene_index.json");
    const sourcePath = "game_assets_source.json";
    const gameAssetsSource = staged.has(sourcePath) ? readJson(sourcePath) : null;
    const distribution = {...manifest, runtimeConfig, sceneIndex, gameAssetsSource, readScene};
    if (reuseActive) {
      const record = await control.match(journalUrl);
      const pending = record ? await record.json().catch(() => null) : null;
      if (pending?.stage === "verified" &&
          pending.target_identity?.unit === "client" &&
          pending.target_identity.version === manifest.version &&
          pending.manifest_sha256 === manifestHash) {
        for (const [index, entry] of manifest.files.entries()) {
          const parts = planned.value.files[index].parts;
          const readback = await boundary(async () => {
            const parent = await opfsDirectory(parts.slice(0, -1));
            const handle = await parent.getFileHandle(parts.at(-1));
            return verifiedBytes(await handle.getFile(), entry, "static");
          });
          if (!readback.ok) return corruptData("static", entry.path, readback.error);
          if (!readback.value.ok) return readback.value;
        }
        await control.put(journalUrl, Response.json({...pending, stage: "committed"}));
      }
      return ok(distribution);
    }
    // No existing file is touched until every candidate byte sequence has been verified.
    const directory = await opfsDirectory([], true);
    onProgress("配布ファイルを保存中", 0, manifest.files.length);
    for (const [index, entry] of manifest.files.entries()) {
      const bytes = {value: staged.get(entry.path)};
      const parts = planned.value.files[index].parts;
      let parent = directory;
      for (const part of parts.slice(0, -1))
        parent = await parent.getDirectoryHandle(part, {create: true});
      await writeFile(parent, parts.at(-1), bytes.value);
      const handle = await parent.getFileHandle(parts.at(-1));
      const saved = await verifiedBytes(await handle.getFile(), entry, "static");
      if (!saved.ok) return saved;
      const url = new URL("./" + entry.path, location.href);
      const type = planned.value.files[index].content_type;
      await cache.put(url, new Response(saved.value, {headers: {"Content-Type": type}}));
      const cached = await cache.match(url);
      if (!cached) return corruptData("static", entry.path, "missing_cached_file");
      const verified = await verifiedBytes(await cached.blob(), entry, "static");
      if (!verified.ok) return verified;
      onProgress("配布ファイルを保存中", index + 1, manifest.files.length);
    }
    // The completion marker is published only after the entire immutable set is verified.
    await cache.put(new URL("./distribution.json", baseUrl), new Response(downloaded.value, {
      headers: {"Content-Type": "application/json", "X-ReORSG-Manifest-SHA256": manifestHash},
    }));
    await recordStage("verified");
    const registration = await navigator.serviceWorker.register("./sw.js", {scope: "./"});
    await navigator.serviceWorker.ready;
    const worker = registration.active;
    if (!worker) return fail("オフライン起動を有効にできませんでした");
    const current = await control.match(activeUrl);
    if ((current ? await current.text() : null) !== activeName)
      return fail("保存済み配布の参照が変更されました。再試行してください。");
    const activated = await new Promise(resolve => {
      const channel = new MessageChannel();
      const timeout = setTimeout(() => resolve(false), 10000);
      channel.port1.onmessage = event => {
        clearTimeout(timeout);
        channel.port1.close();
        resolve(event.data?.ok === true);
      };
      worker.postMessage({type: "activate", version: manifest.version, operationId: journal.operation_id}, [channel.port2]);
    });
    if (!activated) return fail("オフライン保存の確定に失敗しました");
    await recordStage("committed");
    await caches.delete(stagingName);
    return ok(distribution);
  });
  return result.ok ? result.value : result;
}
