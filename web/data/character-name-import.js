import {assetPolicy, digest, opfsDirectory, readFileIfPresent, writeFile} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {assetPreferences} from "./asset-preferences.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";
import {generation, guardedWrite} from "./offline-store.js";

const DIRECTORY = ["assets", "memorial", "json", "collection"];
const DECODER = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true});

export async function importCharacterNames(file, confirmReplacement) {
  const expectedGeneration = await generation();
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("名称ファイルが大きすぎます。");
  const bytes = await file.arrayBuffer();
  const checked = JSON.parse(rustCore().validate_character_name_collection(file.name, DECODER.decode(bytes)));
  if (!checked.ok) return checked;
  const checksum = await digest(bytes);
  return guardedWrite(expectedGeneration, async () => {
    await requireSettledAssetOperations();
    const directory = await opfsDirectory(DIRECTORY, true);
    const previous = await readFileIfPresent(directory, file.name);
    const previousBytes = previous ? await previous.arrayBuffer() : null;
    if (previousBytes && await digest(previousBytes) === checksum) return {ok:true};
    if (previous) {
      if (!(await assetPreferences()).allow_user_asset_override)
        throw new Error("既存ファイルを置き換えるには、素材の上書きを許可してください。");
      if (!confirmReplacement(file.name)) return {ok:true, cancelled:true};
    }
    const staging = file.name + ".pending";
    try {
      await writeFile(directory, staging, bytes);
      const staged = await readFileIfPresent(directory, staging);
      if (!staged || await digest(await staged.arrayBuffer()) !== checksum)
        throw new Error("名称ファイルの一時保存を確認できませんでした。");
      try {
        await writeFile(directory, file.name, staged);
        const saved = await readFileIfPresent(directory, file.name);
        if (!saved || await digest(await saved.arrayBuffer()) !== checksum)
          throw new Error("名称ファイルの保存を確認できませんでした。");
      } catch (error) {
        const current = await readFileIfPresent(directory, file.name);
        if (previousBytes) {
          if (!current || await digest(await current.arrayBuffer()) !== await digest(previousBytes))
            await writeFile(directory, file.name, previousBytes);
        } else if (current) {
          await directory.removeEntry(file.name);
        }
        throw error;
      }
      return {ok:true};
    } finally {
      if (await readFileIfPresent(directory, staging)) await directory.removeEntry(staging);
    }
  });
}
