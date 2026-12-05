import {assetPolicy} from "../shared/io.js";

async function children(directory) {
  const handles = [];
  for await (const handle of directory.values()) handles.push(handle);
  const order = assetPolicy("assetImportDirectoryEntries", handles.map(({name, kind}) => [name, kind]));
  if (!order.ok) throw new Error(order.error);
  return order.value.map(index => handles[index]).values();
}

export async function countImportDirectory(directory) {
  const stack = [{directory, entries: await children(directory)}];
  const files = [];
  while (stack.length) {
    const {value: handle, done} = stack.at(-1).entries.next();
    if (done) {
      stack.pop();
    } else if (handle.kind === "directory") {
      for (const ancestor of stack) {
        if (await handle.isSameEntry(ancestor.directory)) throw new Error("フォルダの循環を検出しました。");
      }
      stack.push({directory: handle, entries: await children(handle)});
    } else {
      files.push(await handle.getFile());
    }
  }
  return files;
}
