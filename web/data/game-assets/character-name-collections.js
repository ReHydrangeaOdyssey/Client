import {assetPolicy, boundary, opfsDirectory, readDirectoryFile} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {DECODER} from "./game-assets-files.js";

export async function readCharacterNameCollections() {
  const names = ["CUT", "STICK", "HIT", "SHOOT"];
  const unavailable = (exception, source) => {
    if (exception?.name !== "NotFoundError") reportError("CHARACTER_NAME_COLLECTION_READ_FAILED", {
      component:"game_assets", operation:"read_character_names", exception,
      detail:{source, diagnostic:"character_name_collection_unreadable"},
    });
    return "";
  };
  const read = await boundary(() => navigator.locks.request("asset-storage-io", {mode:"shared"}, async () => {
    let directory;
    try {
      directory = await opfsDirectory(["assets", "memorial", "json", "collection"]);
    } catch (error) {
      unavailable(error, "collection_directory");
      return names.map(() => "");
    }
    const limit = assetPolicy("jsonByteLimit");
    return Promise.all(names.map(async name => {
      try {
        const file = await readDirectoryFile(directory, name + ".json");
        if (!limit.ok || file.size > limit.value) throw new Error("名称ファイルが大きすぎます。");
        return DECODER.decode(await file.arrayBuffer());
      }
      catch (error) { return unavailable(error, name.toLowerCase()); }
    }));
  }));
  if (read.ok) return read.value;
  unavailable(read.exception, "collection_lock");
  return names.map(() => "");
}
