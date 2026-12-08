const lockName = "client-error-log";
const filename = "error.log";
const snapshotLimit = 64 * 1024 * 1024;

async function logFile(create) {
  if (!navigator.storage?.getDirectory)
    throw new DOMException("Origin-private storage unavailable", "SecurityError");
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle("log", {create});
  return directory.getFileHandle(filename, {create});
}

function withLogLock(work) {
  if (!navigator.locks) throw new DOMException("Exclusive log access unavailable", "NotSupportedError");
  return navigator.locks.request(lockName, {mode:"exclusive"}, work);
}

export async function initializeLogFile() {
  await withLogLock(() => logFile(true));
}

async function endsWithNewline(file) {
  return file.size === 0 || await file.slice(-1).text() === "\n";
}

export async function appendLogLine(line) {
  await withLogLock(async () => {
    const handle = await logFile(true);
    const file = await handle.getFile();
    const separator = await endsWithNewline(file) ? "" : "\n";
    const writer = await handle.createWritable({keepExistingData:true});
    try {
      await writer.write({type:"write", position:file.size, data:separator + line});
      await writer.close();
    } catch (error) {
      try { await writer.abort(); } catch { /* The stream may already be closed. */ }
      throw error;
    }
  });
}

export async function snapshotLog() {
  return withLogLock(async () => {
    let handle;
    try {
      handle = await logFile(false);
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
      handle = await logFile(true);
    }
    const file = await handle.getFile();
    if (file.size > snapshotLimit) return {tooLarge:true};
    // Materialize a bounded snapshot while the lock protects the source File.
    const bytes = await file.arrayBuffer();
    const text = new TextDecoder().decode(bytes);
    const lines = text.split("\n");
    let incomplete = lines.pop() !== "";
    for (const line of lines) {
      try { if (JSON.parse(line)?.level !== "ERROR") incomplete = true; }
      catch { incomplete = true; }
    }
    return {blob:new Blob([bytes], {type:"text/plain;charset=utf-8"}), incomplete};
  });
}
