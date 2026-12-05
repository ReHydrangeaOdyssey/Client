import {opfsDirectory, writeFile} from "../shared/io.js";

export async function readSettingText(name) {
  try {
    const directory = await opfsDirectory(["settings"]);
    return await (await (await directory.getFileHandle(name)).getFile()).text();
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

export async function writeValidatedSetting(name, temporary, text, validate) {
  const directory = await opfsDirectory(["settings"], true);
  await writeFile(directory, temporary, text);
  const saved = await (await (await directory.getFileHandle(temporary)).getFile()).text();
  validate(saved);
  if (saved !== text) throw new Error("設定の読戻しが一致しません。");
  await directory.removeEntry(temporary);
  await writeFile(directory, name, saved);
}
