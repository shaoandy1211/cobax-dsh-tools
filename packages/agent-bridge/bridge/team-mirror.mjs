// Only projections enter the bridge journal. The scheduler never consumes team rows.
const boards = new Map();
const statuses = new Set(['pending','in_progress','completed','deleted']);
const string = value => typeof value === 'string' && value.length > 0;

function projection(task) {
  if (!task || !string(task.id) || typeof task.subject !== 'string' || !statuses.has(task.status) ||
      !Number.isSafeInteger(task.revision) || task.revision < 1 ||
      !Array.isArray(task.blockedBy) || !task.blockedBy.every(string) ||
      (task.ownerId != null && !string(task.ownerId))) throw Error('unsupported Team task fields');
  return {id:task.id,subject:task.subject,status:task.status,owner:task.ownerId ?? null,
    blockedBy:task.blockedBy,revision:task.revision};
}

export function mergeTeam({sessionId,seq,full,rows,enabled},append) {
  if (!string(sessionId) || !Number.isSafeInteger(seq) || seq < -1 ||
      !Array.isArray(rows) || (!full && rows.length !== (enabled === false ? 0 : 1))) throw Error('invalid Team update');
  const incoming = rows.map(projection);
  const board = boards.get(sessionId);
  if (seq < (board?.snapshot ?? -2)) return;
  const changes = [];
  const present = new Set(incoming.map(row => row.id));
  for (const row of incoming) {
    const old = board?.tasks.get(row.id);
    if (!old || (seq >= old.seq && row.revision > old.revision)) changes.push({...row,seq});
  }
  if (full && board) for (const old of board.tasks.values()) {
    if (!present.has(old.id) && old.seq <= seq && old.status !== 'deleted')
      changes.push({...old,status:'deleted',seq});
  }
  if (changes.length || (typeof enabled === 'boolean' && enabled !== board?.enabled && seq >= (board?.modeSeq ?? -2)) || (full && seq > (board?.snapshot ?? -2)))
    append({type:'team',sessionId,seq,full,enabled,changes});
}

export function foldTeam({sessionId,seq,full,enabled,changes}) {
  if (!boards.has(sessionId)) boards.set(sessionId,{snapshot:-2,tasks:new Map()});
  const board = boards.get(sessionId);
  if (full) board.snapshot = seq;
  if (typeof enabled === 'boolean' && seq >= (board.modeSeq ?? -2)) {
    board.enabled = enabled;
    board.modeSeq = seq;
  }
  for (const row of changes) board.tasks.set(row.id,row);
}

export function teamRows() {
  const rows = [];
  for (const [sessionId,board] of boards) for (const {seq,...task} of board.tasks.values()) {
    if (task.status !== 'deleted') rows.push({...task,teamEnabled:board.enabled,sessionId,originSessionId:sessionId,
      ownerSessionId:task.owner ?? sessionId,source:'team',readOnly:true});
  }
  return rows;
}
