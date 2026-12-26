// Workflow safety rules, checked on every pull request (node --test, no dependencies).
// Generic form of the template repo's workflow-credentials.test.cjs: a reviewer
// cannot reliably spot these mistakes in YAML, so a test does it.
const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  // Comment lines are dropped so prose such as "reach secrets." is not read as code.
  .map((f) => ({
    file: f,
    text: readFileSync(join(dir, f), "utf8").replace(/^\s*#.*\n/gm, ""),
  }));

function jobs(text) {
  const body = text.split(/^jobs:\n/m)[1] ?? "";
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const header = (block) => block.split(/^ {4}steps:\n/m)[0];
const steps = (block) => block.split(/^ {6}- /m).slice(1);
const canWrite = (block) =>
  /contents: write|write-all|create-github-app-token|packages: write/.test(block);
const runsProjectCode = (block) =>
  /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/.test(
    block,
  );

for (const { file, text } of workflows) {
  test(`${file}: third-party actions are pinned to a full commit SHA`, () => {
    for (const m of text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      const ref = m[1];
      // ./ and $/ are actions in this repository; $/ reads them at the workflow's own commit.
      if (ref.startsWith("./") || ref.startsWith("$/") || ref.startsWith("docker://")) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not pinned to a commit SHA`);
    }
  });

  test(`${file}: permissions are declared, at the top or on every job`, () => {
    if (/^permissions:/m.test(text)) return;
    for (const [name, block] of Object.entries(jobs(text))) {
      assert.match(header(block), /^ {4}permissions:/m, `${name} has no permissions block`);
    }
  });

  test(`${file}: secrets reach steps, never the whole workflow or job`, () => {
    const top = text.split(/^jobs:\n/m)[0];
    assert.doesNotMatch(top, /secrets\./, "workflow-level env holds a secret");
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue; // reusable workflow call passes secrets: explicitly
      const env = /^ {4}env:\n((?: {6}.*\n)*)/m.exec(header(block))?.[1] ?? "";
      assert.doesNotMatch(env, /secrets\./, `${name} puts a secret in job-level env`);
    }
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue;
      assert.ok(!(canWrite(block) && runsProjectCode(block)), `${name} can write and runs code`);
    }
  });

  if (/^\s*pull_request_target:/m.test(text)) {
    test(`${file}: pull_request_target never checks out the pull request's code`, () => {
      assert.doesNotMatch(
        text,
        /ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)/,
        "pull_request_target runs with secrets; checking out the PR head runs untrusted code with them",
      );
    });
  }
}

test("every job that checks out code does not keep the token unless it pushes", () => {
  for (const { file, text } of workflows) {
    for (const [name, block] of Object.entries(jobs(text))) {
      for (const step of steps(block)) {
        if (!/uses: actions\/checkout@/.test(step)) continue;
        if (/persist-credentials: true/.test(step)) {
          assert.ok(canWrite(block), `${file} ${name} keeps checkout credentials but never writes`);
        }
      }
    }
  }
});

// The production hold. A mistake here either skips every deploy or reports one that never ran.
{
  const { text } = workflows.find(({ file }) => file === "deploy-production.yml");
  const all = jobs(text);
  const inProduction = (block) => /^ {4}environment:\n {6}name: production\n/m.test(header(block));

  test("deploy-production.yml: the hold is read only by steps inside the production environment", () => {
    // Outside those steps GitHub leaves out environment variables, so the hold would never lift.
    assert.doesNotMatch(text.split(/^jobs:\n/m)[0], /DRIVE_CORE_PROD_LIVE/);
    const readers = Object.entries(all).filter(([, block]) => block.includes("vars.DRIVE_CORE_PROD_LIVE"));
    assert.deepEqual(readers.map(([name]) => name).sort(), ["deploy_production", "production_hold"]);
    for (const [name, block] of readers) {
      assert.ok(inProduction(block), `${name} reads the hold outside the production environment`);
      assert.doesNotMatch(header(block), /DRIVE_CORE_PROD_LIVE/, `${name} reads the hold before its steps`);
    }
  });

  test("deploy-production.yml: the deploy needs the hold lifted and every earlier job to pass", () => {
    const deploy = header(all.deploy_production);
    assert.match(deploy, /^ {4}needs: \[production_hold, core_mirror\]$/m);
    assert.equal(
      /^ {4}if: (.*)$/m.exec(deploy)?.[1],
      "github.repository == 'TogetherWeOwn/riaklo-drive' && github.ref == 'refs/heads/main' && needs.production_hold.outputs.live == 'true'",
    );
    assert.match(header(all.production_hold), /^ {6}live: \$\{\{ steps\.hold\.outputs\.live \}\}$/m);
    assert.doesNotMatch(text, /continue-on-error/);
  });

  test("deploy-production.yml: only a finished deploy reports a production deploy", () => {
    for (const [name, block] of Object.entries(all)) {
      if (name === "deploy_production") continue;
      assert.doesNotMatch(block, /createCommitStatus|statuses: write/, `${name} can post a deploy status`);
      // A green job in an environment records a successful deployment unless it opts out.
      if (inProduction(block)) assert.match(header(block), /^ {6}deployment: false$/m, `${name} records a deployment`);
    }
    const last = steps(all.deploy_production).at(-1);
    assert.match(last, /createCommitStatus/);
    assert.doesNotMatch(last, /^ {8}if:/m, "the status step must not run after a failed deploy");
  });
}

test("no workflow pushes to main, where changes land through reviewed pull requests", () => {
  for (const { file, text } of workflows) {
    assert.doesNotMatch(text, /git push[^\n]*\bmain\b/, `${file} pushes to main`);
  }
});
