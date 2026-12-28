const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, join } = require("node:path");
const { test } = require("node:test");

const REPO_ROOT = join(__dirname, "..", "..");
const PREVIEW_WORKFLOW = join(__dirname, "..", "workflows", "preview.yml");
const CLEANUP_WORKFLOW = join(__dirname, "..", "workflows", "preview-cleanup.yml");
const EXPECTED_DELETE_ARGS = [
  ".github/scripts/test_site_sweep.py",
  "--project",
  "riaklo",
  "--only",
  "ts-riaklo-drivepr42",
  "--delete-site",
  "--apply",
];

const STUB_DRIVER = `
const { execFileSync } = require("node:child_process");
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");

const [tool, ...args] = process.argv.slice(2);
const statePath = process.env.STUB_STATE;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const save = () => writeFileSync(statePath, JSON.stringify(state));
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1] ?? null;
};
const respond = (payload, jqFilter) => {
  const out = jqFilter
    ? execFileSync("jq", ["-r", jqFilter], { input: JSON.stringify(payload), encoding: "utf8" })
    : JSON.stringify(payload);
  process.stdout.write(out);
  process.exit(0);
};
const fail = (msg, code = 1) => {
  if (msg) process.stderr.write(msg + "\\n");
  process.exit(code);
};

if (tool === "gh") {
  if (!process.env.GH_TOKEN) fail("missing GH_TOKEN");
  if (args[0] === "api" && args[1] === "graphql") {
    if (state.failGraphql) fail("stubbed GitHub GraphQL outage");
    respond(
      {
        data: {
          repository: {
            pullRequest: {
              state: state.pr.state,
              headRefOid: state.pr.headRefOid,
              labels: { nodes: state.pr.labels.map((name) => ({ name })) },
              timelineItems: { nodes: state.pr.timeline },
            },
          },
        },
      },
      flag("--jq"),
    );
  }
  if (args[0] === "pr" && args[1] === "view") {
    if (state.failGraphql) fail("stubbed GitHub PR lookup outage");
    respond({
      state: state.pr.state,
      headRefOid: state.pr.headRefOid,
      labels: state.pr.labels.map((name) => ({ name })),
    });
  }
  if (args[0] === "pr" && args[1] === "edit") {
    if (args[2] !== String(state.pr.number) || flag("--repo") !== "owner/riaklo-drive") {
      fail("unexpected gh pr edit target: " + JSON.stringify(args));
    }
    const removeLabel = flag("--remove-label");
    const addLabel = flag("--add-label");
    if (removeLabel) {
      if (state.failClearLabel) {
        state.commands.push({ tool, action: "remove-label-failed", args });
        save();
        fail("stubbed label removal failure");
      }
      state.pr.labels = state.pr.labels.filter((name) => name !== removeLabel);
      state.pr.timeline.push({ __typename: "UnlabeledEvent", label: { name: removeLabel } });
      state.commands.push({ tool, action: "remove-label", label: removeLabel, args });
      save();
      process.exit(0);
    }
    if (addLabel) {
      if (!state.pr.labels.includes(addLabel)) state.pr.labels.push(addLabel);
      state.pr.timeline.push({
        __typename: "LabeledEvent",
        actor: { login: "github-actions" },
        label: { name: addLabel },
      });
      state.commands.push({ tool, action: "add-label", label: addLabel, args });
      save();
      process.exit(0);
    }
  }
  if (args[0] === "api") {
    const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
    const jqFilter = flag("--jq");
    if (endpoint.includes("/actions/workflows/ci.yml/runs")) {
      respond({ workflow_runs: state.runs }, jqFilter);
    }
    const artMatch = /\\/actions\\/runs\\/(\\d+)\\/artifacts/.exec(endpoint);
    if (artMatch) {
      const nameFilter = new URLSearchParams(endpoint.split("?")[1] ?? "").get("name");
      const items = state.artifacts[artMatch[1]] ?? [];
      respond(
        { artifacts: nameFilter ? items.filter((item) => item.name === nameFilter) : items },
        jqFilter,
      );
    }
    if (endpoint.endsWith("/issues")) {
      const fields = args.filter((_, i) => args[i - 1] === "-f");
      const matches =
        (!fields.includes("state=closed") || state.pr.state !== "OPEN") &&
        (!fields.includes("labels=preview") || state.pr.labels.includes("preview"));
      respond(matches ? [{ number: state.pr.number, pull_request: {} }] : [], jqFilter);
    }
  }
  fail("unexpected gh invocation: " + JSON.stringify(args), 99);
}

if (tool === "python3") {
  const script = args.find((arg) => arg.endsWith(".py")) ?? "";
  if (script.endsWith("test_site_sweep.py")) {
    if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
      fail("missing Cloudflare credentials");
    }
    state.commands.push({ tool, action: "delete-site", args });
    if (state.deleteOutcome === "cancelled") {
      save();
      process.exit(143);
    }
    if (state.deleteOutcome === "failure") {
      save();
      fail("stubbed sweep deletion failure");
    }
    state.siteExists = false;
    save();
    process.exit(0);
  }
  if (script.endsWith("deploy_drive.py")) {
    state.commands.push({ tool, action: "deploy-site", args });
    if (state.failDeploy) {
      save();
      fail("stubbed deploy failure");
    }
    state.siteExists = true;
    save();
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        "web_url=https://ts-riaklo-drivepr" + state.pr.number + ".example.invalid\\n",
      );
    }
    process.exit(0);
  }
  fail("unexpected python3 invocation: " + JSON.stringify(args), 99);
}

if (tool === "npm") {
  state.commands.push({ tool, action: "npm", args });
  save();
  process.exit(0);
}

fail("unexpected stub tool: " + tool, 99);
`;

const indentOf = (line) => line.length - line.trimStart().length;

function unquote(value) {
  let quote = null;
  let end = value.length;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote && value[i - 1] !== "\\") quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || value[i - 1] === " ")) {
      end = i;
      break;
    }
  }
  const trimmed = value.slice(0, end).trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function consumeBlock(lines, start, parentIndent, indicator) {
  const raw = [];
  let i = start;
  while (i < lines.length && (lines[i].trim() === "" || indentOf(lines[i]) > parentIndent)) {
    raw.push(lines[i]);
    i += 1;
  }
  const blockIndent = raw.reduce(
    (min, line) => (line.trim() === "" ? min : Math.min(min, indentOf(line))),
    Infinity,
  );
  const stripped = raw.map((line) => (line.trim() === "" ? "" : line.slice(blockIndent)));
  while (stripped.length && stripped.at(-1) === "") stripped.pop();
  const text = indicator.startsWith(">")
    ? stripped.map((line) => line.trim()).filter(Boolean).join(" ")
    : stripped.join("\n") + (indicator.endsWith("-") ? "" : "\n");
  return { text, next: i };
}

function skipNested(lines, start, parentIndent) {
  let i = start;
  while (i < lines.length && (lines[i].trim() === "" || indentOf(lines[i]) > parentIndent)) i += 1;
  return i;
}

function parseMap(lines, start, mapIndent) {
  const map = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) {
      i += 1;
      continue;
    }
    const ind = indentOf(line);
    if (ind < mapIndent) break;
    if (ind > mapIndent) {
      i += 1;
      continue;
    }
    const match = /^([\w-]+):(?:\s+(.*))?$/.exec(line.slice(mapIndent));
    if (!match) break;
    const [, key, rest = ""] = match;
    if (/^[|>][+-]?$/.test(rest.trim())) {
      const block = consumeBlock(lines, i + 1, mapIndent, rest.trim());
      map[key] = block.text;
      i = block.next;
    } else if (rest.trim() === "") {
      i = skipNested(lines, i + 1, mapIndent);
    } else {
      map[key] = unquote(rest);
      i += 1;
    }
  }
  return { value: map, next: i };
}

function parseSteps(lines, start, listIndent) {
  const steps = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) {
      i += 1;
      continue;
    }
    const ind = indentOf(line);
    if (ind < listIndent) break;
    if (ind !== listIndent || !line.slice(ind).startsWith("- ")) {
      i += 1;
      continue;
    }
    const fieldIndent = listIndent + 2;
    const chunk = [" ".repeat(fieldIndent) + line.slice(fieldIndent)];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (next.trim() !== "") {
        const nextInd = indentOf(next);
        if (nextInd < listIndent || (nextInd === listIndent && next.slice(nextInd).startsWith("- "))) {
          break;
        }
      }
      chunk.push(next);
      i += 1;
    }
    const step = { id: null, name: null, ifExpr: null, uses: null, env: {}, run: null };
    for (let s = 0; s < chunk.length; ) {
      const sl = chunk[s];
      if (sl.trim() === "" || /^\s*#/.test(sl) || indentOf(sl) !== fieldIndent) {
        s += 1;
        continue;
      }
      const match = /^([\w-]+):(?:\s+(.*))?$/.exec(sl.slice(fieldIndent));
      if (!match) {
        s += 1;
        continue;
      }
      const [, key, raw = ""] = match;
      const rest = raw.trim();
      if (/^[|>][+-]?$/.test(rest)) {
        const block = consumeBlock(chunk, s + 1, fieldIndent, rest);
        if (key === "run") step.run = block.text;
        else if (key === "if") step.ifExpr = block.text;
        s = block.next;
      } else if (rest === "" && key === "env") {
        const parsed = parseMap(chunk, s + 1, fieldIndent + 2);
        step.env = parsed.value;
        s = parsed.next;
      } else if (rest === "") {
        s = skipNested(chunk, s + 1, fieldIndent);
      } else {
        const val = unquote(rest);
        if (key === "if") step.ifExpr = val;
        else if (key in step) step[key] = val;
        s += 1;
      }
    }
    steps.push(step);
  }
  return { steps, next: i };
}

function parseWorkflow(filePath) {
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  const workflow = { topConcurrency: false, jobs: {} };
  let inJobs = false;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) {
      i += 1;
      continue;
    }
    const ind = indentOf(line);
    if (ind === 0) {
      if (/^concurrency:/.test(line)) workflow.topConcurrency = true;
      inJobs = /^jobs:\s*$/.test(line);
      i += 1;
      continue;
    }
    if (!inJobs || ind !== 2) {
      i += 1;
      continue;
    }
    const jobMatch = /^([\w-]+):\s*$/.exec(line.slice(2));
    if (!jobMatch) {
      i += 1;
      continue;
    }
    const job = { concurrency: null, permissions: {}, env: {}, steps: [] };
    i += 1;
    while (i < lines.length) {
      const jl = lines[i];
      if (jl.trim() === "" || /^\s*#/.test(jl)) {
        i += 1;
        continue;
      }
      const jInd = indentOf(jl);
      if (jInd <= 2) break;
      if (jInd !== 4) {
        i += 1;
        continue;
      }
      const field = /^([\w-]+):(?:\s+(.*))?$/.exec(jl.slice(4));
      if (!field) {
        i += 1;
        continue;
      }
      const [, key, raw = ""] = field;
      const rest = raw.trim();
      if (/^[|>][+-]?$/.test(rest)) {
        i = consumeBlock(lines, i + 1, 4, rest).next;
      } else if (rest === "" && (key === "concurrency" || key === "permissions" || key === "env")) {
        const parsed = parseMap(lines, i + 1, 6);
        job[key] = parsed.value;
        i = parsed.next;
      } else if (rest === "" && key === "steps") {
        const parsed = parseSteps(lines, i + 1, 6);
        job.steps = parsed.steps;
        i = parsed.next;
      } else if (rest === "") {
        i = skipNested(lines, i + 1, 4);
      } else {
        i += 1;
      }
    }
    workflow.jobs[jobMatch[1]] = job;
  }
  return workflow;
}

function evalExpr(source, ctx) {
  const tokens = [];
  for (let i = 0; i < source.length; ) {
    if (/\s/.test(source[i])) {
      i += 1;
    } else if (/^(&&|\|\||==|!=)/.test(source.slice(i))) {
      tokens.push({ type: "op", value: source.slice(i, i + 2) });
      i += 2;
    } else if ("!()[].".includes(source[i])) {
      tokens.push({ type: "punct", value: source[i] });
      i += 1;
    } else if (source[i] === "'") {
      let value = "";
      i += 1;
      while (i < source.length) {
        if (source[i] === "'" && source[i + 1] === "'") {
          value += "'";
          i += 2;
        } else if (source[i] === "'") {
          i += 1;
          break;
        } else {
          value += source[i++];
        }
      }
      tokens.push({ type: "str", value });
    } else if (/[0-9]/.test(source[i])) {
      const m = /^[0-9]+/.exec(source.slice(i))[0];
      tokens.push({ type: "num", value: Number(m) });
      i += m.length;
    } else if (/[A-Za-z_]/.test(source[i])) {
      const m = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(source.slice(i))[0];
      tokens.push({ type: "ident", value: m });
      i += m.length;
    } else {
      throw new Error(`Unsupported workflow expression token at ${i} in: ${source}`);
    }
  }

  let pos = 0;
  const peek = () => tokens[pos] ?? null;
  const next = () => tokens[pos++];
  const eq = (a, b) => {
    const l = a ?? "";
    const r = b ?? "";
    return typeof l === "string" || typeof r === "string" ? String(l) === String(r) : l === r;
  };
  const parseOr = () => {
    let val = parseAnd();
    while (peek()?.type === "op" && peek().value === "||") {
      next();
      const rhs = parseAnd();
      val = val || rhs;
    }
    return val;
  };
  const parseAnd = () => {
    let val = parseEq();
    while (peek()?.type === "op" && peek().value === "&&") {
      next();
      const rhs = parseEq();
      val = val && rhs;
    }
    return val;
  };
  const parseEq = () => {
    let val = parseUnary();
    while (peek()?.type === "op" && (peek().value === "==" || peek().value === "!=")) {
      const op = next().value;
      const rhs = parseUnary();
      val = op === "==" ? eq(val, rhs) : !eq(val, rhs);
    }
    return val;
  };
  const parseUnary = () =>
    peek()?.type === "punct" && peek().value === "!" ? (next(), !parseUnary()) : parsePrimary();
  const parsePrimary = () => {
    const tok = next();
    assert.ok(tok, `Unexpected end of expression: ${source}`);
    if (tok.type === "punct" && tok.value === "(") {
      const val = parseOr();
      assert.equal(next()?.value, ")", `Unclosed parenthesis in: ${source}`);
      return val;
    }
    if (tok.type === "str" || tok.type === "num") return tok.value;
    if (tok.type === "ident") {
      if (peek()?.value === "(") {
        next();
        assert.equal(next()?.value, ")", `Unexpected arguments to ${tok.value}() in: ${source}`);
        const statusFns = {
          success: ctx.jobStatus === "success",
          failure: ctx.jobStatus === "failure",
          cancelled: ctx.jobStatus === "cancelled",
          always: true,
        };
        assert.ok(tok.value in statusFns, `Unsupported workflow function ${tok.value}() in: ${source}`);
        return statusFns[tok.value];
      }
      if (tok.value === "true") return true;
      if (tok.value === "false") return false;
      if (tok.value === "null") return null;
      let val = ctx[tok.value];
      while (peek()?.value === "." || peek()?.value === "[") {
        if (next().value === ".") {
          const prop = next();
          assert.equal(prop?.type, "ident", `Expected property name in: ${source}`);
          val = val?.[prop.value];
        } else {
          const idx = parseOr();
          assert.equal(next()?.value, "]", `Unclosed index in: ${source}`);
          val = val?.[idx];
        }
      }
      return val;
    }
    throw new Error(`Unexpected token ${JSON.stringify(tok)} in: ${source}`);
  };

  const result = parseOr();
  assert.equal(pos, tokens.length, `Unparsed trailing tokens in: ${source}`);
  return result;
}

const interpolate = (text, ctx) =>
  String(text).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) => String(evalExpr(expr.trim(), ctx) ?? ""));

function shouldRunStep(ifExpr, ctx) {
  if (!ifExpr) return ctx.jobStatus === "success";
  const cleaned = ifExpr.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").trim();
  if (!/\b(?:success|failure|cancelled|always)\s*\(/.test(cleaned) && ctx.jobStatus !== "success") {
    return false;
  }
  return Boolean(evalExpr(cleaned, ctx));
}

function parseOutputs(filePath) {
  const outputs = {};
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq !== -1) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
}

const labeled = (login, name = "preview") => ({ __typename: "LabeledEvent", actor: { login }, label: { name } });
const unlabeled = (name = "preview") => ({ __typename: "UnlabeledEvent", label: { name } });
const closedEvent = () => ({ __typename: "ClosedEvent" });

function withHarness(initialState, fn) {
  const dir = mkdtempSync(join(tmpdir(), "preview-concurrency-"));
  const binDir = join(dir, "bin");
  const driverPath = join(dir, "stub-driver.cjs");
  const statePath = join(dir, "state.json");
  const runnerTemp = join(dir, "runner-temp");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  writeFileSync(driverPath, STUB_DRIVER);
  for (const tool of ["gh", "python3", "npm"]) {
    const stubPath = join(binDir, tool);
    writeFileSync(stubPath, `#!/bin/sh\nexec "${process.execPath}" "${driverPath}" "${tool}" "$@"\n`);
    chmodSync(stubPath, 0o755);
  }
  const state = {
    pr: {
      number: 42,
      state: "OPEN",
      headRefOid: "sha-current",
      labels: ["preview"],
      timeline: [labeled("alice")],
    },
    runs: [
      {
        id: 9001,
        head_repository: { full_name: "owner/riaklo-drive" },
        pull_requests: [{ number: 42 }],
      },
    ],
    artifacts: { 9001: [{ name: "drive-preview-bundle-42", expired: false }] },
    siteExists: true,
    failGraphql: false,
    failClearLabel: false,
    deleteOutcome: "success",
    failDeploy: false,
    commands: [],
    ...initialState,
  };
  writeFileSync(statePath, JSON.stringify(state));

  const harness = {
    dir,
    binDir,
    runnerTemp,
    statePath,
    readState: () => JSON.parse(readFileSync(statePath, "utf8")),
    updateState: (patch) => {
      const current = JSON.parse(readFileSync(statePath, "utf8"));
      writeFileSync(statePath, JSON.stringify({ ...current, ...patch }));
    },
  };
  try {
    return fn(harness);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeEventContext(harness, options = {}) {
  const {
    eventName = "workflow_run",
    prNumber = 42,
    headSha = "sha-current",
    eventRunId = 9001,
    matrixNumber = prNumber,
  } = options;
  const event = { repository: { default_branch: "main" } };
  if (eventName === "pull_request_target") {
    event.pull_request = { number: prNumber, head: { sha: headSha } };
  } else if (eventName === "workflow_run") {
    event.workflow_run = { id: eventRunId, head_sha: headSha, pull_requests: [{ number: prNumber }] };
  }
  return {
    github: {
      repository: "owner/riaklo-drive",
      token: "stub-gh-token",
      workspace: REPO_ROOT,
      event_name: eventName,
      event,
    },
    matrix: { number: matrixNumber },
    secrets: {
      CLOUDFLARE_API_TOKEN: "stub-cf-token",
      CLOUDFLARE_ACCOUNT_ID: "stub-cf-account",
      CF_WEB_ANALYTICS_TOKEN: "stub-analytics-token",
    },
    runner: { temp: harness.runnerTemp },
    env: {},
    steps: {},
    jobStatus: "success",
  };
}

function runJob(workflowPath, jobName, harness, options = {}) {
  const job = parseWorkflow(workflowPath).jobs[jobName];
  assert.ok(job, `Missing job ${jobName} in ${workflowPath}`);
  const ctx = makeEventContext(harness, options);
  ctx.env = Object.fromEntries(
    Object.entries(job.env).map(([key, value]) => [key, interpolate(value, ctx)]),
  );

  for (let i = 0; i < job.steps.length; i += 1) {
    const step = job.steps[i];
    const stepKey = step.id ?? `step_${i}`;
    if (!shouldRunStep(step.ifExpr, ctx)) {
      ctx.steps[stepKey] = { outputs: {}, outcome: "skipped" };
      continue;
    }
    if (step.run === null) {
      ctx.steps[stepKey] = { outputs: {}, outcome: "success" };
      continue;
    }
    const outputFile = join(harness.dir, `${jobName}-${i}-output`);
    writeFileSync(outputFile, "");
    const stepEnv = {
      PATH: harness.binDir + delimiter + process.env.PATH,
      HOME: harness.dir,
      TMPDIR: harness.dir,
      RUNNER_TEMP: harness.runnerTemp,
      GITHUB_REPOSITORY: ctx.github.repository,
      GITHUB_OUTPUT: outputFile,
      STUB_STATE: harness.statePath,
      ...ctx.env,
      ...Object.fromEntries(
        Object.entries(step.env).map(([key, value]) => [key, interpolate(value, ctx)]),
      ),
    };
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", interpolate(step.run, ctx)],
      { cwd: REPO_ROOT, env: stepEnv, encoding: "utf8" },
    );
    let outcome = "success";
    if (result.status === 143) {
      outcome = "cancelled";
      ctx.jobStatus = "cancelled";
    } else if (result.status !== 0) {
      outcome = "failure";
      if (ctx.jobStatus === "success") ctx.jobStatus = "failure";
    }
    ctx.steps[stepKey] = { outputs: parseOutputs(outputFile), outcome, status: result.status };
  }

  return { jobStatus: ctx.jobStatus, steps: ctx.steps, state: harness.readState() };
}

test("preview.yml and preview-cleanup.yml share the per-PR job-level concurrency lock", () => {
  const preview = parseWorkflow(PREVIEW_WORKFLOW);
  const cleanup = parseWorkflow(CLEANUP_WORKFLOW);
  assert.equal(preview.topConcurrency, false);
  assert.equal(cleanup.topConcurrency, false);

  const deployJob = preview.jobs.deploy_preview;
  const cleanupJob = cleanup.jobs.cleanup_pr;
  const sweepJob = cleanup.jobs.sweep_pr;
  assert.equal(deployJob.concurrency?.["cancel-in-progress"], "false");
  assert.equal(cleanupJob.concurrency?.["cancel-in-progress"], "false");
  assert.equal(sweepJob.concurrency?.["cancel-in-progress"], "false");
  assert.equal(deployJob.permissions["pull-requests"], "write");

  withHarness({}, (harness) => {
    const workflowRunCtx = makeEventContext(harness, { eventName: "workflow_run", prNumber: 42 });
    const labeledCtx = makeEventContext(harness, { eventName: "pull_request_target", prNumber: 42 });
    assert.equal(interpolate(deployJob.concurrency.group, workflowRunCtx), "preview-42");
    assert.equal(interpolate(deployJob.concurrency.group, labeledCtx), "preview-42");
    assert.equal(interpolate(cleanupJob.concurrency.group, labeledCtx), "preview-42");
    assert.equal(interpolate(sweepJob.concurrency.group, workflowRunCtx), "preview-42");
  });
});

for (const [label, options, runs] of [
  ["workflow_run with matching CI", { eventName: "workflow_run", headSha: "sha-current" }, undefined],
  ["pull_request_target with no CI run", { eventName: "pull_request_target", headSha: "sha-current" }, []],
  ["workflow_run with stale commit", { eventName: "workflow_run", headSha: "sha-older" }, []],
]) {
  test(`unlabeled PR at lock time deletes the preview site (${label})`, () => {
    withHarness(
      {
        pr: {
          number: 42,
          state: "OPEN",
          headRefOid: "sha-current",
          labels: [],
          timeline: [labeled("alice"), unlabeled()],
        },
        ...(runs !== undefined ? { runs } : {}),
      },
      (harness) => {
        const result = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness, options);
        assert.equal(result.jobStatus, "success");
        assert.equal(result.state.siteExists, false);
        assert.deepEqual(result.state.pr.labels, []);
        assert.deepEqual(
          result.state.commands.map((cmd) => cmd.action),
          ["delete-site"],
        );
        assert.deepEqual(result.state.commands[0].args, EXPECTED_DELETE_ARGS);
      },
    );
  });
}

for (const [label, prState, timeline] of [
  ["closed PR", "CLOSED", [labeled("alice"), closedEvent()]],
  ["merged PR", "MERGED", [labeled("alice"), closedEvent()]],
  ["reopened PR without a fresh label", "OPEN", [labeled("alice"), closedEvent()]],
]) {
  test(`${label} at lock time clears the label before deleting the site, even with no CI run`, () => {
    withHarness(
      {
        pr: { number: 42, state: prState, headRefOid: "sha-current", labels: ["preview"], timeline },
        runs: [],
        artifacts: {},
      },
      (harness) => {
        const result = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness, {
          eventName: "pull_request_target",
          headSha: "sha-current",
        });
        assert.equal(result.jobStatus, "success");
        assert.equal(result.state.siteExists, false);
        assert.deepEqual(result.state.pr.labels, []);
        assert.deepEqual(
          result.state.commands.map((cmd) => cmd.action),
          ["remove-label", "delete-site"],
        );
        assert.deepEqual(result.state.commands[1].args, EXPECTED_DELETE_ARGS);
      },
    );
  });
}

test("failed cleanup on an unlabeled PR restores the marker and retries cleanly without redeploying", () => {
  withHarness(
    {
      pr: {
        number: 42,
        state: "OPEN",
        headRefOid: "sha-current",
        labels: [],
        timeline: [labeled("alice"), unlabeled()],
      },
      deleteOutcome: "failure",
    },
    (harness) => {
      const first = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness);
      assert.equal(first.jobStatus, "failure");
      assert.equal(first.state.siteExists, true);
      assert.deepEqual(first.state.pr.labels, ["preview"]);
      assert.deepEqual(
        first.state.commands.map((cmd) => cmd.action),
        ["delete-site", "add-label"],
      );

      harness.updateState({ deleteOutcome: "success", commands: [] });
      const retry = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness);
      assert.equal(retry.jobStatus, "success");
      assert.equal(retry.state.siteExists, false);
      assert.deepEqual(retry.state.pr.labels, []);
      assert.deepEqual(
        retry.state.commands.map((cmd) => cmd.action),
        ["remove-label", "delete-site"],
      );
    },
  );
});

for (const outcome of ["failure", "cancelled"]) {
  test(`${outcome} during closed-PR cleanup restores the label so scheduled preview-cleanup retries it`, () => {
    withHarness(
      {
        pr: {
          number: 42,
          state: "CLOSED",
          headRefOid: "sha-current",
          labels: ["preview"],
          timeline: [labeled("alice"), closedEvent()],
        },
        deleteOutcome: outcome,
      },
      (harness) => {
        const failed = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness);
        assert.equal(failed.jobStatus, outcome);
        assert.equal(failed.state.siteExists, true);
        assert.deepEqual(failed.state.pr.labels, ["preview"]);
        assert.deepEqual(
          failed.state.commands.map((cmd) => cmd.action),
          ["remove-label", "delete-site", "add-label"],
        );

        harness.updateState({ deleteOutcome: "success", commands: [] });
        const listed = runJob(CLEANUP_WORKFLOW, "list_closed_previews", harness, {
          eventName: "schedule",
        });
        assert.equal(listed.jobStatus, "success");
        assert.deepEqual(JSON.parse(listed.steps.list.outputs.numbers), [42]);

        const swept = runJob(CLEANUP_WORKFLOW, "sweep_pr", harness, {
          eventName: "schedule",
          matrixNumber: 42,
        });
        assert.equal(swept.jobStatus, "success");
        assert.equal(swept.state.siteExists, false);
        assert.deepEqual(swept.state.pr.labels, []);
        assert.deepEqual(
          swept.state.commands.map((cmd) => cmd.action),
          ["remove-label", "delete-site"],
        );
      },
    );
  });
}

test("failed label removal on a closed PR stops before deletion and keeps the teardown marker", () => {
  withHarness(
    {
      pr: {
        number: 42,
        state: "CLOSED",
        headRefOid: "sha-current",
        labels: ["preview"],
        timeline: [labeled("alice"), closedEvent()],
      },
      failClearLabel: true,
    },
    (harness) => {
      const result = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness);
      assert.equal(result.jobStatus, "failure");
      assert.equal(result.state.siteExists, true);
      assert.deepEqual(result.state.pr.labels, ["preview"]);
      assert.equal(result.state.commands.some((cmd) => cmd.action === "delete-site"), false);
    },
  );
});

for (const eventName of ["workflow_run", "pull_request_target"]) {
  test(`still-eligible preview stays intact and deploys (${eventName})`, () => {
    withHarness({}, (harness) => {
      const result = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness, { eventName });
      assert.equal(result.jobStatus, "success");
      assert.equal(result.state.siteExists, true);
      assert.deepEqual(result.state.pr.labels, ["preview"]);
      assert.equal(result.state.commands.some((cmd) => cmd.action === "delete-site"), false);
      assert.equal(result.state.commands.some((cmd) => cmd.action === "remove-label"), false);
      assert.equal(result.state.commands.some((cmd) => cmd.action === "add-label"), false);

      const deploys = result.state.commands.filter((cmd) => cmd.action === "deploy-site");
      assert.equal(deploys.length, 1);
      assert.equal(deploys[0].args[deploys[0].args.indexOf("--site-key") + 1], "drivepr42");
      assert.ok(deploys[0].args.includes("--keep-site"));
    });
  });
}

test("deploy failure on a still-eligible PR does not delete the site or alter labels", () => {
  withHarness({ failDeploy: true }, (harness) => {
    const result = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness);
    assert.equal(result.jobStatus, "failure");
    assert.equal(result.state.siteExists, true);
    assert.deepEqual(result.state.pr.labels, ["preview"]);
    assert.equal(result.state.commands.some((cmd) => cmd.action === "delete-site"), false);
    assert.equal(result.state.commands.some((cmd) => cmd.action === "remove-label"), false);
    assert.equal(result.state.commands.some((cmd) => cmd.action === "add-label"), false);
  });
});

for (const [label, patch, options] of [
  ["stale commit SHA", {}, { eventName: "workflow_run", headSha: "sha-older" }],
  [
    "expired CI bundle",
    { artifacts: { 9001: [{ name: "drive-preview-bundle-42", expired: true }] } },
    { eventName: "workflow_run", headSha: "sha-current" },
  ],
  [
    "no matching CI run yet",
    { runs: [], artifacts: {} },
    { eventName: "pull_request_target", headSha: "sha-current" },
  ],
]) {
  test(`still-eligible preview is preserved when deploy skips (${label})`, () => {
    withHarness(patch, (harness) => {
      const result = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness, options);
      assert.equal(result.jobStatus, "success");
      assert.equal(result.state.siteExists, true);
      assert.deepEqual(result.state.pr.labels, ["preview"]);
      assert.deepEqual(result.state.commands, []);
    });
  });
}

test("GitHub outage during lock-time check fails without deleting or changing labels", () => {
  withHarness({ failGraphql: true }, (harness) => {
    const result = runJob(PREVIEW_WORKFLOW, "deploy_preview", harness);
    assert.equal(result.jobStatus, "failure");
    assert.equal(result.state.siteExists, true);
    assert.deepEqual(result.state.pr.labels, ["preview"]);
    assert.deepEqual(result.state.commands, []);
  });
});
