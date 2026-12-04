import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const active = status => status === 'running' || status === 'queued';
export const compact = (s, limit = 160) => String(s ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  .replace(/(?:authorization|cookie|password|secret|api[_-]?key|token)\s*["']?\s*[:=]\s*[^\r\n]+/gi, '<REDACTED>')
  .replace(/\b(?:Bearer\s+\S+|sk-[\w-]{10,}|gh[pousr]_\w{12,})/gi, '<REDACTED>')
  .replace(/[\u0000-\u0020]+/g, ' ').trim().slice(0, limit);

export async function changes(cwd) {
  const git = async (...args) => (await exec('git', ['--no-optional-locks', '-C', cwd, ...args],
    { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })).stdout;
  const root = (await git('rev-parse', '--show-toplevel')).trimEnd();
  const rows = (await git('status', '--porcelain=v1', '-z', '--no-renames', '-uall')).split('\0').filter(Boolean);
  const entries = rows.map(row => {
    const absolute = path.join(root, row.slice(3));
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    return [path.relative(cwd, absolute).split(path.sep).join('/'), [row.slice(0, 2), stat?.size, stat?.mtimeMs].join(':')];
  });
  const diff = rows.length ? await git('diff', '--no-ext-diff', '--stat') : '';
  return { files: Object.fromEntries(entries), stat: compact(diff.trimEnd().split('\n').at(-1)) };
}

export function tail(file) {
  if (!fs.existsSync(file)) return { bytes: 0, mtime: 0, lines: [] };
  const fd = fs.openSync(file, 'r');
  try {
    const { size: bytes, mtimeMs: mtime } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(bytes, 128 * 1024));
    const length = fs.readSync(fd, buf, 0, buf.length, bytes - buf.length);
    const lines = buf.toString('utf8', 0, length).split(/[\r\n]+/).filter(Boolean).slice(-200);
    return { bytes, mtime, lines };
  } finally { fs.closeSync(fd); }
}

export function runCost(run, promptBytes, outputBytes) {
  return { tokens:run.usage?.totalTokens ?? Math.ceil((promptBytes + outputBytes) / 4),
    credits:run.usage?.aiCredits ?? run.estimatedCredits ?? 0 };
}
export function exceeds(budget, spent, cost) {
  return cost.tokens + (spent?.tokens ?? 0) > (budget?.maxTokens ?? Infinity)
    || cost.credits + (spent?.credits ?? 0) > (budget?.maxCredits ?? Infinity);
}

export function observe(t, run, log, git) {
  const files = Object.keys(git.files).filter(f => git.files[f] !== t.baseline?.[f]);
  const outside = files.filter(f => t.spec.allowedPaths && !t.spec.allowedPaths.some(p => {
    const rel = path.relative(path.resolve(run.cwd, p), path.resolve(run.cwd, f));
    return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
  }));
  const errors = log.lines.filter(s => /\b(error|failed|exception)\b|错误|失败/i.test(s));
  const classify = s => /\b(error|failed|exception)\b|错误|失败/i.test(s) ? 'error'
    : /^\s*[$>]|(?:command|exec|shell)\s*[:( ]/i.test(s) ? 'command'
    : /tool[_ :]|调用工具/i.test(s) ? 'tool' : 'milestone';
  const last = log.lines.at(-1);
  const kind = last ? classify(last) : files.length ? 'file' : 'idle';
  const detail = compact(last || (files.length ? 'Changed ' + files.at(-1) : 'Waiting for output'));
  const forbidden = t.spec.forbiddenActions?.find(word => [...log.lines,...files].some(s => s.toLowerCase().includes(word.toLowerCase())));
  const cost = runCost(run,t.promptBytes ?? Buffer.byteLength(t.spec.prompt),log.bytes);
  const over = exceeds(t.spec.budget,t.spent,cost);
  const repeated = errors.length >= 3 && errors.slice(-3).every(s => s.trim() === errors.at(-1).trim());
  const silent = Date.now() - (log.mtime || Date.parse(run.startedAt)) >= (t.spec.stallMs ?? 300000);
  const reason = forbidden ? 'forbidden-action' : over ? 'budget' : repeated ? 'loop'
    : outside.length ? 'drift-scope' : run.status === 'running' && silent ? 'stall' : null;
  const progress = { runId: run.id, kind, detail, at:new Date(log.mtime || Date.parse(run.startedAt)).toISOString(),
    bytes: log.bytes, mtime: log.mtime, files: files.slice(0, 12),
    diff: git.stat, error: compact(errors.at(-1)), milestone: compact(log.lines.findLast(s => classify(s) === 'milestone')),
    command:compact(log.lines.findLast(s => classify(s) === 'command')),
    tool:compact(log.lines.findLast(s => classify(s) === 'tool')) };
  return { progress, reason, evidence: compact(forbidden || outside.at(0) || reason) };
}
