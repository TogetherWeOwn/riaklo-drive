// Decides whether deploy-production.yml may deploy, from DRIVE_CORE_PROD_LIVE in the production
// environment. Exactly `true` deploys. Unset or exactly `false` is the owner's hold, so the deploy
// is skipped. Anything else is a mistake and fails the run.
const { appendFileSync } = require("node:fs");

function isLive(setting) {
  if (setting === "true") return true;
  // GitHub passes an unset variable to the step as an empty string.
  if (setting === "" || setting === "false") return false;
  throw new Error(
    setting === undefined
      ? "DRIVE_CORE_PROD_LIVE was not passed to this step."
      : `DRIVE_CORE_PROD_LIVE must be exactly true, exactly false, or unset. It is ${JSON.stringify(setting)}.`,
  );
}

function main() {
  const setting = process.env.DRIVE_CORE_PROD_LIVE;
  const live = isLive(setting);
  appendFileSync(process.env.GITHUB_OUTPUT, `live=${live}\n`);
  if (live) {
    console.log("DRIVE_CORE_PROD_LIVE is true. The deploy can run.");
    return;
  }
  const reason = `Production is on hold: DRIVE_CORE_PROD_LIVE is ${setting || "not set"} in the production environment. Nothing was deployed.`;
  console.log(`::notice title=Production deploy skipped::${reason}`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Production deploy skipped\n\n${reason}\n`);
}

try {
  main();
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exit(1);
}
