#!/usr/bin/env node
// classify — run the review prompt headless via `opencode run`, read-only.
//
// This is the LLM step of the pipeline. The reviewer READS the tree: it runs
// `git diff`, opens the changed files and the spec checkout, and reasons over
// the checked-out branch. The permission config below is the opencode
// equivalent of review.sh's `--allowed-tools Read Grep Glob Agent Task
// "Bash(git diff:*)"...`: edit/write/webfetch/websearch are absent, and bash is
// limited to read-only git plumbing. The model cannot modify the tree or reach
// the network.
//
// Env:
//   REVIEW_PACKET    path to the packet JSON written by build-context.mjs
//   REVIEW_PROMPT    path to prompt.md
//   REVIEW_MODEL     provider/model (default: opencode-go/deepseek-v4.1-flash)
//   REVIEW_OUT       where the verdict is written
//   REVIEW_DIR       working directory (the checked-out PR branch)
//   REVIEW_TIMEOUT_MS safety cap; a quality review may take a while
//   OPENCODE_API_KEY the opencode-go provider key

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const __dirname = dirname(new URL(import.meta.url).pathname);

const PACKET = process.env.REVIEW_PACKET || join(__dirname, '..', '.review', 'packet.json');
const PROMPT = process.env.REVIEW_PROMPT || join(__dirname, '..', 'prompt.md');
const MODEL = process.env.REVIEW_MODEL || 'opencode-go/deepseek-v4.1-flash';
const OUT = process.env.REVIEW_OUT || join(dirname(PACKET), 'verdict.json');
const DIR = process.env.REVIEW_DIR || process.env.GITHUB_WORKSPACE || process.cwd();
const TIMEOUT_MS = Number(process.env.REVIEW_TIMEOUT_MS || 1800000);

// The reviewer may only read. V2 permissions are an ordered rule list; the last
// matching rule wins, so the blanket deny comes first and the read-only
// exceptions follow. `subagent` is the subagent tool's permission action. The
// spec checkout lives under runner.temp, OUTSIDE the working tree, so
// external_directory is opened for exactly that root — not globally. edit,
// webfetch and websearch stay denied, so an open external path still cannot
// exfiltrate or mutate anything.
const externalRoots = [process.env.SPEC_REPO_DIR].filter(Boolean);

const permissions = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'grep', resource: '*', effect: 'allow' },
  { action: 'glob', resource: '*', effect: 'allow' },
  { action: 'subagent', resource: '*', effect: 'allow' },
  ...externalRoots.flatMap((r) => {
    const root = r.replace(/\/$/, '');
    return [
      { action: 'external_directory', resource: root + '/*', effect: 'allow' },
      { action: 'read', resource: root + '/*', effect: 'allow' },
    ];
  }),
  ...['git diff *', 'git log *', 'git show *', 'git ls-files *', 'git status *', 'git rev-parse *', 'git merge-base *'].map(
    (resource) => ({ action: 'shell', resource, effect: 'allow' }),
  ),
];

const { packet } = JSON.parse(readFileSync(PACKET, 'utf8'));
const body = readFileSync(PROMPT, 'utf8');

const prompt =
  body +
  '\n\n# Context packet — reason over this JSON\n\n```json\n' +
  JSON.stringify(packet) +
  '\n```\n\nTool-name note for THIS harness: the subagent tool is called `task` here, not `Agent`. ' +
  'Where the skill says to spawn with the `Agent` tool, use `task` (it is permitted and it works; ' +
  'do not infer a prohibition).\n\n' +
  'The branch is checked out at the working directory. Now output ONLY the verdict JSON object ' +
  'described above. No prose, no fences, nothing after the closing brace.';

function runOpencode() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'opencode',
      ['run', '--standalone', '--log-level', 'error', '--format', 'json', '--model', MODEL, prompt],
      {
        cwd: DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        // PWD must follow cwd: the standalone server resolves its project
        // location from PWD, and a stale PWD makes it review the wrong tree.
        env: { ...process.env, PWD: DIR, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions }) },
      },
    );

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(
        new Error(
          `opencode timeout after ${TIMEOUT_MS} ms; stderr tail: ${stderr.slice(-1200)}`,
        ),
      );
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // The TAIL, not the head: stderr's head is opencode's startup banner and
      // the reason for a failure lives at the end (myne-md/myne#1022).
      //
      // A failure that opencode reports as an event (`{"type":"error"}`) lands
      // on STDOUT, never on stderr: `--log-level error` keeps the log quiet and
      // the run ends with exit 1 and 0 bytes of stderr. Reporting only the
      // stderr tail therefore threw the reason away, and eighteen consecutive
      // runs on PR #66 read `opencode exit 1: 0 bytes of stderr` while the
      // actual cause (provider.auth 401, an expired OPENCODE_API_KEY) sat in an
      // event this function had in hand. Read the error events out of stdout.
      if (code !== 0) {
        const reason = errorOf(stdout);
        return reject(
          new Error(
            `opencode exit ${code}: ${stderr.length} bytes of stderr` +
              (reason ? `, stdout error event: ${reason}` : ', no error event on stdout') +
              `, stderr tail:\n${stderr.slice(-2000)}`,
          ),
        );
      }
      resolve(stdout);
    });
  });
}

// The reason a run failed, pulled from the error events opencode writes to
// stdout. Shape: {type:'error', error:{type, message, status, response:{body}}}.
function errorOf(ndjson) {
  const found = [];
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type !== 'error') continue;
    const e = ev.error || {};
    const head = [e.type, e.message, e.status && `status ${e.status}`].filter(Boolean).join(': ');
    const body = e.response && e.response.body ? ` body=${String(e.response.body).slice(0, 400)}` : '';
    found.push(head + body);
  }
  return found.join(' | ');
}

function textOf(ndjson) {
  const parts = [];
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') parts.push(ev.part.text);
  }
  return parts.join('');
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new Error('no JSON object found in model output');
  }
  const slice = text.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch (err) {
    const m = /position (\d+)/.exec(err.message);
    const at = m ? Number(m[1]) : -1;
    const ctx = at >= 0 ? slice.slice(Math.max(0, at - 90), at + 90) : slice.slice(0, 180);
    throw new Error(`the verdict is not valid JSON: ${err.message}\n  around offset ${at}: ...${ctx}...`);
  }
}

async function main() {
  console.log(`classify: model=${MODEL} dir=${DIR}`);
  const raw = await runOpencode();
  const text = textOf(raw);
  const verdict = extractJson(text);
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(verdict));
  console.log(`classify: verdict written to ${OUT}`);
}

main().catch((e) => {
  console.error(`classify: ${e.message}`);
  process.exit(1);
});
