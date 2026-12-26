const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

// Runs the script the way the workflow step does. `undefined` leaves the setting out of the step.
function run(setting) {
  const dir = mkdtempSync(join(tmpdir(), "production-hold-"));
  const files = { GITHUB_OUTPUT: join(dir, "output"), GITHUB_STEP_SUMMARY: join(dir, "summary") };
  try {
    for (const file of Object.values(files)) writeFileSync(file, "");
    const env = { PATH: process.env.PATH, ...files };
    if (setting !== undefined) env.DRIVE_CORE_PROD_LIVE = setting;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [join(__dirname, "production-hold.cjs")],
      { encoding: "utf8", env },
    );
    return {
      status,
      stdout,
      stderr,
      output: readFileSync(files.GITHUB_OUTPUT, "utf8"),
      summary: readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test("exactly true lets the deploy run", () => {
  const result = run("true");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "live=true\n");
  assert.equal(result.summary, "");
  assert.doesNotMatch(result.stdout, /::notice/);
});

// GitHub passes an unset variable to a step as an empty string.
for (const [name, setting] of [["unset", ""], ["false", "false"]]) {
  test(`${name} holds the deploy and says why`, () => {
    const result = run(setting);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, "live=false\n");
    assert.match(result.stdout, /^::notice title=Production deploy skipped::.*DRIVE_CORE_PROD_LIVE/m);
    assert.match(result.summary, /Production deploy skipped[\s\S]*DRIVE_CORE_PROD_LIVE/);
  });
}

for (const setting of ["True", "TRUE", "False", " true", "true ", "true\n", "false\n", " ", "1", "0", "yes", "null"]) {
  test(`${JSON.stringify(setting)} is malformed and fails the run`, () => {
    const result = run(setting);
    assert.equal(result.status, 1);
    assert.equal(result.output, "");
    assert.equal(result.summary, "");
    assert.match(result.stderr, /^::error::DRIVE_CORE_PROD_LIVE/m);
  });
}

test("a step that does not pass the setting fails instead of looking like a hold", () => {
  const result = run(undefined);
  assert.equal(result.status, 1);
  assert.equal(result.output, "");
  assert.match(result.stderr, /^::error::DRIVE_CORE_PROD_LIVE/m);
});
