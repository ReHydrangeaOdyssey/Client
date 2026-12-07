import {assetPolicy} from "../shared/io.js";
import {allocateLocalId, assetWriterTransaction} from "./offline-store.js";

function unconfirmed(cause) {
  return Object.assign(new Error("以前の素材書込みの終了を確認できません。", {cause}), {
    supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED",
    reason: "writer_stop_unconfirmed",
  });
}

function validate(owner) {
  const result = assetPolicy("assetWriterState", owner);
  if (!result.ok) throw unconfirmed(result.error);
  return result.value;
}

export function verifyAssetWriterStopped(path = null, operationId = null) {
  return assetWriterTransaction((owner, fresh) => {
    if (owner === undefined && fresh && operationId === null) return {};
    const state = validate(owner);
    if (operationId !== null && !state.tickets.some(ticket => ticket.operation_id === operationId))
      throw unconfirmed();
    if (state.tickets.some(ticket => ticket.state === "issued" &&
        (path === null || ticket.paths.includes(path)))) throw unconfirmed();
    return {};
  });
}

export function verifyBatchWriterStopped(batch, paths) {
  return assetWriterTransaction((owner, fresh) => {
    if (owner === undefined && fresh) throw unconfirmed();
    const state = validate(owner);
    const ticket = state.tickets.find(ticket => ticket.operation_id === batch.operation_id &&
      ticket.job_id === batch.job_id && ticket.attempt_id === batch.attempt_id &&
      ticket.state === "drained" && paths.every(path => ticket.paths.includes(path)));
    if (!ticket || state.tickets.some(ticket => ticket.state === "issued")) throw unconfirmed();
    return {};
  });
}

export async function beginAssetWriterRecovery() {
  const interrupted = await assetWriterTransaction((owner, fresh) => {
    if (owner === undefined && fresh) return {answer: null};
    const state = validate(owner);
    const issued = state.tickets.some(ticket => ticket.state === "issued");
    return {answer: issued && state.state !== "recovering" ? state.writer_epoch : null};
  });
  if (interrupted === null) return;
  const epoch = await allocateLocalId("operation_id");
  await assetWriterTransaction(owner => {
    const state = validate(owner);
    if (state.writer_epoch !== interrupted || epoch <= interrupted) throw unconfirmed();
    return {owner: validate({...state, writer_epoch: epoch, state: "recovering"})};
  }, true);
}

// The caller holds both asset locks and has already checked for unresolved legacy operations.
async function issueDestinationWrite(operationId, paths, job) {
  const epoch = await allocateLocalId("operation_id");
  const ticketId = await allocateLocalId("operation_id");
  const identity = {ticket_id: ticketId, writer_epoch: epoch, worker_slot: 0};
  return assetWriterTransaction((owner, fresh) => {
    if (owner !== undefined || !fresh) {
      const previous = validate(owner);
      if (previous.tickets.some(ticket => ticket.state === "issued")) throw unconfirmed();
    }
    const ticket = {...identity, operation_id: operationId, paths, state: "issued",
      job_id: job?.job_id ?? null, attempt_id: job?.attempt_id ?? null};
    const active = validate({schema_version: 1, writer_epoch: epoch, state: "active", tickets: [ticket]});
    return {owner: active, answer: identity};
  }, true);
}

function drainDestinationWrite(identity) {
  return assetWriterTransaction(owner => {
    const result = assetPolicy("drainAssetWriterTicket", owner, identity);
    if (!result.ok) throw unconfirmed(result.error);
    return {owner: {...result.value, state: "draining"}};
  }, true);
}

export async function trackDestinationWrites(operationId, destinations, write, job = null) {
  const paths = new Set();
  for (const destination of destinations) {
    const parts = destination.slice(2).split("/");
    for (let length = 1; length <= parts.length; length++)
      paths.add("./" + parts.slice(0, length).join("/"));
  }
  const identity = await issueDestinationWrite(operationId, [...paths].sort(), job);
  let writeError;
  try {
    await write();
  } catch (error) {
    if (error.ioStopUnconfirmed) throw unconfirmed(error);
    writeError = error;
  }
  try {
    await drainDestinationWrite(identity);
  } catch (error) {
    throw unconfirmed(error);
  }
  if (writeError) throw writeError;
}
