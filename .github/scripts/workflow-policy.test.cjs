// Workflow safety rules, checked on every pull request (node --test, no dependencies).
// Generic form of the template repo's workflow-credentials.test.cjs: a reviewer
// cannot reliably spot these mistakes in YAML, so a test does it.
const assert = require("node:assert/strict");
const { existsSync, readdirSync, readFileSync } = require("node:fs");
const { dirname, join, normalize } = require("node:path");
const { test } = require("node:test");

const repoRoot = join(__dirname, "..", "..");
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

const PERM_RANK = { none: 0, read: 1, write: 2 };
const NEED = (scope, level) => [{ scope, level }];
const ISSUE_OR_PR = (level) => [{ scope: "issues", level }, { scope: "pull-requests", level }];

const REST_PERMISSIONS = {
  "repos.compareCommitsWithBasehead": NEED("contents", "read"),
  "repos.createCommitStatus": NEED("statuses", "write"),
  "repos.getCollaboratorPermissionLevel": NEED("metadata", "read"),
  "repos.getCombinedStatusForRef": NEED("statuses", "read"),
  "repos.getCommit": NEED("contents", "read"),
  "repos.getContent": NEED("contents", "read"),
  "issues.addLabels": ISSUE_OR_PR("write"),
  "issues.createComment": ISSUE_OR_PR("write"),
  "issues.createLabel": ISSUE_OR_PR("write"),
  "issues.getLabel": ISSUE_OR_PR("read"),
  "issues.listComments": ISSUE_OR_PR("read"),
  "issues.listForRepo": NEED("issues", "read"),
  "issues.listLabelsOnIssue": ISSUE_OR_PR("read"),
  "issues.removeLabel": ISSUE_OR_PR("write"),
  "issues.update": ISSUE_OR_PR("write"),
  "issues.updateComment": ISSUE_OR_PR("write"),
  "issues.updateLabel": ISSUE_OR_PR("write"),
  "pulls.list": NEED("pull-requests", "read"),
  "pulls.update": NEED("pull-requests", "write"),
};

const REPO_SEGMENT = "(?:[^/]+/[^/]+|\\$[A-Za-z_][A-Za-z0-9_]*|\\$\\{[^}]+\\}|\\{[^}]+\\})";
const REST_ENDPOINTS = [
  { method: "GET", pattern: /^repos\/\$TARGET_REPO$/, need: NEED("metadata", "read") },
  { method: "GET", pattern: new RegExp(`^repos/${REPO_SEGMENT}/issues$`), need: NEED("issues", "read") },
  { method: "GET", pattern: new RegExp(`^repos/${REPO_SEGMENT}/pulls/[^/]+$`), need: NEED("pull-requests", "read") },
  { method: "GET", pattern: new RegExp(`^repos/${REPO_SEGMENT}/compare/[^/]+$`), need: NEED("contents", "read") },
  { method: "GET", pattern: new RegExp(`^repos/${REPO_SEGMENT}/actions/workflows/[^/]+/runs$`), need: NEED("actions", "read") },
  { method: "GET", pattern: new RegExp(`^repos/${REPO_SEGMENT}/actions/runs/[^/]+/artifacts$`), need: NEED("actions", "read") },
];

const GH_CLI_PERMISSIONS = {
  "pr create": NEED("pull-requests", "write"),
  "pr edit": NEED("pull-requests", "write"),
  "pr list": NEED("pull-requests", "read"),
  "pr view": NEED("pull-requests", "read"),
  "release edit": NEED("contents", "write"),
};

const GRAPHQL_REPO_FIELDS = {
  issue: NEED("issues", "read"),
  issues: NEED("issues", "read"),
  pullRequest: NEED("pull-requests", "read"),
  pullRequests: NEED("pull-requests", "read"),
  releases: NEED("contents", "read"),
};

const GRAPHQL_SEARCH_TYPES = {
  Issue: NEED("issues", "read"),
  PullRequest: NEED("pull-requests", "read"),
};

const GRAPHQL_NESTED_FIELDS = {
  checkRuns: NEED("checks", "read"),
  checkSuites: NEED("checks", "read"),
  deployments: NEED("deployments", "read"),
  status: NEED("statuses", "read"),
  statusCheckRollup: NEED("statuses", "read"),
};

const ACTION_PERMISSIONS = {
  "actions/cache/restore": () => [],
  "actions/cache/save": () => [],
  "actions/checkout": () => [NEED("contents", "read")],
  "actions/create-github-app-token": () => [],
  "actions/download-artifact": (withMap) => (withMap["run-id"] ? [NEED("actions", "read")] : []),
  "actions/github-script": () => [],
  "actions/setup-node": () => [],
  "actions/stale": (withMap) => {
    const needs = [NEED("actions", "write")];
    const off = (a, b) => withMap[a] === "-1" && withMap[b] === "-1";
    if (!off("days-before-issue-stale", "days-before-issue-close")) needs.push(NEED("issues", "write"));
    if (!off("days-before-pr-stale", "days-before-pr-close")) needs.push(NEED("pull-requests", "write"));
    return needs;
  },
  "actions/upload-artifact": () => [],
  "dtolnay/rust-toolchain": () => [],
  "mitchellh/vouch/action/check-user": () => [NEED("contents", "read")],
  "softprops/action-gh-release": () => [NEED("contents", "write")],
  "Swatinem/rust-cache": () => [],
};

const GH_API_VALUE_FLAGS = new Set([
  "-X", "--method", "-f", "-F", "--field", "--raw-field",
  "-H", "--header", "-q", "--jq", "-t", "--template",
  "--cache", "--input", "--hostname", "--preview",
]);

function parsePermissionsBlock(text, indent) {
  const match = new RegExp(`^ {${indent}}permissions:[ \\t]*(.*)$`, "m").exec(text);
  if (!match) return null;
  const inline = match[1].replace(/\s+#.*$/, "").trim();
  if (inline === "{}") return {};
  if (inline === "read-all") return { "*": "read" };
  if (inline === "write-all") return { "*": "write" };
  const perms = {};
  for (const line of text.slice(match.index + match[0].length + 1).split("\n")) {
    if (line.trim() === "") continue;
    const entry = new RegExp(`^ {${indent + 2}}([a-z-]+):\\s*(read|write|none)\\b`).exec(
      line.replace(/\s+#.*$/, ""),
    );
    if (!entry) break;
    perms[entry[1]] = entry[2];
  }
  return perms;
}

function grantsRequirement(granted, requirement) {
  if (!granted) return false;
  return requirement.some(({ scope, level }) =>
    (scope === "metadata" && level === "read") ||
    (PERM_RANK[granted[scope] ?? granted["*"] ?? "none"] ?? 0) >= (PERM_RANK[level] ?? 0),
  );
}

const formatRequirement = (req) => req.map(({ scope, level }) => `${scope}: ${level}`).join(" or ");
const formatGranted = (granted) => {
  if (!granted) return "none declared";
  const list = Object.entries(granted).map(([s, l]) => `${s}: ${l}`);
  return list.length ? list.join(", ") : "{}";
};

function readYamlScalar(lines, start, keyIndent) {
  const raw = lines[start].slice(lines[start].indexOf(":", keyIndent) + 1).trim();
  if (/^[|>][+-]?\d*$/.test(raw)) {
    const body = [];
    let minIndent = Infinity;
    let i = start + 1;
    for (; i < lines.length; i += 1) {
      if (lines[i].trim() === "") { body.push(""); continue; }
      const lead = /^ */.exec(lines[i])[0].length;
      if (lead <= keyIndent) break;
      minIndent = Math.min(minIndent, lead);
      body.push(lines[i]);
    }
    const base = Number.isFinite(minIndent) ? minIndent : keyIndent + 2;
    const dedented = body.map((l) => (l === "" ? "" : l.slice(base)));
    return { value: raw.startsWith(">") ? dedented.join(" ").trim() : dedented.join("\n"), next: i };
  }
  const clean = raw.replace(/\s+#.*$/, "").trim();
  const quoted = (clean.startsWith("'") && clean.endsWith("'")) || (clean.startsWith('"') && clean.endsWith('"'));
  return { value: quoted ? clean.slice(1, -1) : clean, next: start + 1 };
}

function parseStepList(block) {
  const marker = /^([ ]+)steps:\n/m.exec(block);
  if (!marker) return [];
  const after = block.slice(marker.index + marker[0].length);
  const first = /^([ ]+)- /m.exec(after);
  if (!first) return [];
  const itemIndent = first[1].length;
  const keyIndent = itemIndent + 2;
  return after.split(new RegExp(`^ {${itemIndent}}- `, "m")).slice(1).map((chunk) => {
    const lines = (`${" ".repeat(keyIndent)}${chunk}`).split("\n");
    const step = { uses: null, run: null, with: {} };
    for (let i = 0; i < lines.length; ) {
      const m = new RegExp(`^ {${keyIndent}}([a-zA-Z0-9_-]+):`).exec(lines[i]);
      if (!m) { i += 1; continue; }
      if (m[1] === "uses" || m[1] === "run") {
        const res = readYamlScalar(lines, i, keyIndent);
        step[m[1]] = res.value;
        i = res.next;
      } else if (m[1] === "with") {
        i += 1;
        while (i < lines.length) {
          if (lines[i].trim() === "") { i += 1; continue; }
          const lead = /^ */.exec(lines[i])[0].length;
          if (lead <= keyIndent) break;
          const wm = new RegExp(`^ {${lead}}([a-zA-Z0-9_-]+):`).exec(lines[i]);
          if (!wm) { i += 1; continue; }
          const res = readYamlScalar(lines, i, lead);
          step.with[wm[1]] = res.value;
          i = res.next;
        }
      } else {
        i += 1;
      }
    }
    return step;
  });
}

function stripJsComments(source) {
  let out = "";
  let state = "code";
  let prev = "\n";
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    if (state !== "code") {
      out += ch;
      i += 1;
      if (ch === "\\" && i < source.length) out += source[i++];
      else if (ch === state) { prev = state; state = "code"; }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
    } else if (ch === "'" || ch === '"' || ch === "`") {
      state = ch;
      out += source[i++];
    } else if (ch === "/" && /[([=,:(;!&|?{}\n]/.test(prev)) {
      out += source[i++];
      for (let inClass = false; i < source.length; ) {
        const c = source[i++];
        out += c;
        if (c === "\\" && i < source.length) out += source[i++];
        else if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
      }
      prev = "/";
    } else {
      if (!/\s/.test(ch)) prev = ch;
      out += source[i++];
    }
  }
  return out;
}

function lookupRestEndpoint(method, rawPath, callLabel, source, result) {
  const cleanPath = rawPath.replace(/^\/+/, "").split("?")[0];
  const upper = method.toUpperCase();
  const found = REST_ENDPOINTS.find((e) => e.method === upper && e.pattern.test(cleanPath));
  if (!found) {
    result.unknown.push(`${callLabel} (${source}): add "${upper} ${cleanPath}" to REST_ENDPOINTS`);
    return;
  }
  result.calls.push({ call: callLabel, source, need: found.need });
}

function parseGraphqlDocument(doc, source, result) {
  const tokens = [...doc.replace(/#[^\n]*/g, "").matchAll(/\.\.\.|[{}():,]|"(?:\\.|[^"\\])*"|[A-Za-z_][A-Za-z0-9_]*/g)]
    .map((m) => m[0]);
  let pos = 0;

  const skipParens = () => {
    if (tokens[pos] !== "(") return "";
    const parts = [];
    for (let depth = 0; pos < tokens.length; ) {
      const tok = tokens[pos++];
      parts.push(tok);
      if (tok === "(") depth += 1;
      else if (tok === ")" && --depth === 0) break;
    }
    return parts.join(" ");
  };

  const parseSet = () => {
    if (tokens[pos] !== "{") return null;
    pos += 1;
    const items = [];
    while (pos < tokens.length && tokens[pos] !== "}") {
      if (tokens[pos] === "...") {
        pos += 1;
        if (tokens[pos] === "on") {
          pos += 1;
          items.push({ kind: "fragment", typeName: tokens[pos++], children: parseSet() ?? [] });
        } else {
          items.push({ kind: "spread", name: tokens[pos++] });
        }
        continue;
      }
      let name = tokens[pos++];
      if (tokens[pos] === ":") { pos += 1; name = tokens[pos++]; }
      const args = skipParens();
      while (tokens[pos] === "@") { pos += 2; skipParens(); }
      items.push({ kind: "field", name, args, children: tokens[pos] === "{" ? parseSet() : [] });
    }
    return tokens[pos++] === "}" ? items : null;
  };

  const walkNested = (nodes, prefix) => {
    for (const node of nodes) {
      if (node.kind === "field" && GRAPHQL_NESTED_FIELDS[node.name]) {
        result.calls.push({ call: `graphql ${prefix}.${node.name}`, source, need: GRAPHQL_NESTED_FIELDS[node.name] });
      }
      if (node.children?.length) walkNested(node.children, `${prefix}.${node.name ?? node.typeName}`);
    }
  };

  let op = "query";
  if (["query", "mutation", "subscription"].includes(tokens[pos])) {
    op = tokens[pos++];
    if (tokens[pos] && /^[A-Za-z_]/.test(tokens[pos])) pos += 1;
    skipParens();
  }
  const roots = parseSet();
  if (!roots?.length) { result.unknown.push(`graphql (${source}): could not parse GraphQL document`); return; }
  if (op !== "query") {
    for (const r of roots) result.unknown.push(`graphql ${op} ${r.name ?? "?"} (${source}): unmapped GraphQL ${op}`);
    return;
  }

  for (const root of roots) {
    if (root.kind !== "field") { result.unknown.push(`graphql query (${source}): unsupported root selection`); continue; }
    if (root.name === "repository") {
      if (!root.children.length) { result.unknown.push(`graphql query repository (${source}): empty selection`); continue; }
      for (const child of root.children) {
        const need = child.kind === "field" ? GRAPHQL_REPO_FIELDS[child.name] : null;
        if (!need) { result.unknown.push(`graphql query repository.${child.name ?? "?"} (${source}): add to GRAPHQL_REPO_FIELDS`); continue; }
        result.calls.push({ call: `graphql query repository.${child.name}`, source, need });
        walkNested(child.children, `repository.${child.name}`);
      }
    } else if (root.name === "search") {
      const fragments = [];
      const collect = (nodes) => nodes.forEach((n) => {
        if (n.kind === "fragment") fragments.push(n.typeName);
        if (n.children?.length) collect(n.children);
      });
      collect(root.children);
      if (/\btype\s*:\s*([A-Z_]+)/.exec(root.args)?.[1] !== "ISSUE" || !fragments.length) {
        result.unknown.push(`graphql query search (${source}): unmapped search type or fragments`);
        continue;
      }
      for (const f of fragments) {
        const need = GRAPHQL_SEARCH_TYPES[f];
        if (!need) { result.unknown.push(`graphql query search(... on ${f}) (${source}): add to GRAPHQL_SEARCH_TYPES`); continue; }
        result.calls.push({ call: `graphql query search(${f})`, source, need });
      }
      walkNested(root.children, "search");
    } else {
      result.unknown.push(`graphql query ${root.name} (${source}): add root field handler`);
    }
  }
}

function tokenizeShellCommands(script) {
  const commands = [];
  const text = script.replace(/\\\n/g, " ");
  function parseParameter(start, doubleQuoted = false) {
    // Double-quoted default and assignment words treat single quotes literally.
    // Pattern operators still give single quotes their quoting behavior.
    const literalSingleQuotes = doubleQuoted &&
      /^!?(?:[a-zA-Z_]\w*(?:\[[^\]\n]*\])?|\d+|[@*#?$!_-]):?[-=+?]/.test(text.slice(start));
    let quote = null;
    let i = start;
    while (i < text.length) {
      const ch = text[i];
      const next = text[i + 1];
      if (ch === quote) {
        quote = null;
      } else if (quote !== "'") {
        if (ch === "\\" && next !== undefined) { i += 2; continue; }
        if (ch === "$" && next === "{") { i = parseParameter(i + 2, doubleQuoted || quote === '"'); continue; }
        if (ch === "$" && next === "(") { i = parseChunk(i + 2); continue; }
        if (quote === null && ch === "}") return i + 1;
        if (quote === null && (ch === '"' || (ch === "'" && !literalSingleQuotes))) quote = ch;
      }
      i += 1;
    }
    return i;
  }
  // Each substitution parses its own quotes and returns just past its closing parenthesis.
  function parseChunk(start) {
    let depth = 1;
    let current = [];
    let inputs = [];
    let redirect = null;
    let token = "";
    let hasToken = false;
    const flushToken = () => {
      if (!hasToken) return;
      if (!redirect) current.push(token);
      else if (redirect.includes("<")) inputs.push(token);
      redirect = null;
      token = "";
      hasToken = false;
    };
    const flushCmd = () => {
      flushToken();
      if (current.length) commands.push({ tokens: current, inputs });
      current = [];
      inputs = [];
      redirect = null;
    };
    for (let i = start; i < text.length; ) {
      const ch = text[i];
      if (ch === "#" && !hasToken) { while (i < text.length && text[i] !== "\n") i += 1; continue; }
      if (ch === "(") depth += 1;
      if (ch === ")" && start > 0 && --depth === 0) {
        flushCmd();
        return i + 1;
      }
      if (ch === "$" && text[i + 1] === "{") {
        hasToken = true;
        const end = parseParameter(i + 2);
        token += text.slice(i, end);
        i = end;
        continue;
      }
      // Bash process substitutions supply a filename as part of the current word.
      if ("$<>".includes(ch) && text[i + 1] === "(") {
        hasToken = true;
        const end = parseChunk(i + 2);
        token += text.slice(i, end);
        i = end;
        continue;
      }
      // Only unquoted digits at the start of a word can be a file descriptor.
      const operator = (!hasToken || "<>&".includes(ch)) && /^(?:&>>?|\d*(?:>[>&|]?|<<<|<[<>&]?))/.exec(text.slice(i));
      if (operator) {
        // A redirection consumes one shell word, including any quoted portions.
        flushToken();
        redirect = operator[0];
        i += redirect.length;
      } else if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") {
        flushCmd();
        i += (ch === "|" || ch === "&") && text[i + 1] === ch ? 2 : 1;
      } else if (/\s/.test(ch)) {
        flushToken();
        i += 1;
      } else if (ch === "'") {
        hasToken = true;
        i += 1;
        while (i < text.length && text[i] !== "'") token += text[i++];
        i += 1;
      } else if (ch === '"') {
        hasToken = true;
        i += 1;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\" && i + 1 < text.length) { token += text[i + 1]; i += 2; }
          else if (text[i] === "$" && text[i + 1] === "(") { const end = parseChunk(i + 2); token += text.slice(i, end); i = end; }
          else if (text[i] === "$" && text[i + 1] === "{") { const end = parseParameter(i + 2, true); token += text.slice(i, end); i = end; }
          else token += text[i++];
        }
        i += 1;
      } else if (ch === "\\" && i + 1 < text.length) {
        hasToken = true;
        token += text[i + 1];
        i += 2;
      } else {
        hasToken = true;
        token += text[i++];
      }
    }
    flushCmd();
    return text.length;
  }
  parseChunk(0);
  return commands;
}

function inspectGhCommand(argv, source, result) {
  if (argv[0] === "api") {
    let explicitMethod = null;
    let hasBodyField = false;
    let queryDoc = null;
    let endpoint = null;
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === "-X" || arg === "--method") explicitMethod = argv[++i] ?? "";
      else if (arg.startsWith("--method=")) explicitMethod = arg.slice(9);
      else if (["-f", "-F", "--field", "--raw-field"].includes(arg)) {
        hasBodyField = true;
        const val = argv[++i] ?? "";
        if (val.startsWith("query=")) queryDoc = val.slice(6);
      } else if (arg.startsWith("--field=") || arg.startsWith("--raw-field=")) {
        hasBodyField = true;
        const val = arg.slice(arg.indexOf("=") + 1);
        if (val.startsWith("query=")) queryDoc = val.slice(6);
      } else if (arg === "--input") { hasBodyField = true; i += 1; }
      else if (GH_API_VALUE_FLAGS.has(arg)) i += 1;
      else if (!arg.startsWith("-") && endpoint === null) endpoint = arg;
    }
    if (!endpoint) { result.unknown.push(`gh api (${source}): missing endpoint`); return; }
    if (endpoint === "graphql") {
      if (!queryDoc) result.unknown.push(`gh api graphql (${source}): could not extract query field`);
      else parseGraphqlDocument(queryDoc, source, result);
      return;
    }
    const method = explicitMethod || (hasBodyField ? "POST" : "GET");
    lookupRestEndpoint(method, endpoint, `gh api ${method} ${endpoint}`, source, result);
    return;
  }
  const sub = argv.slice(0, 2).join(" ");
  const need = GH_CLI_PERMISSIONS[sub];
  if (!need) result.unknown.push(`gh ${sub || "?"} (${source}): add to GH_CLI_PERMISSIONS`);
  else result.calls.push({ call: `gh ${sub}`, source, need });
}

const CURL_DATA_FLAGS = new Set([
  "-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json",
]);
const CURL_FORM_FLAGS = new Set(["-F", "--form", "--form-string"]);
// Value-taking options from curl(1) 8.5.0. Their arguments can look like API URLs.
const CURL_VALUE_FLAGS = new Set([
  "--abstract-unix-socket", "--alt-svc", "--aws-sigv4", "--cacert", "--capath", "-E", "--cert", "--cert-type",
  "--ciphers", "-K", "--config", "--connect-timeout", "--connect-to", "-C", "--continue-at", "-b", "--cookie",
  "-c", "--cookie-jar", "--create-file-mode", "--crlfile", "--curves", ...CURL_DATA_FLAGS,
  "--delegation", "--dns-interface", "--dns-ipv4-addr",
  "--dns-ipv6-addr", "--dns-servers", "--doh-url", "-D", "--dump-header", "--egd-file", "--engine",
  "--etag-compare", "--etag-save", "--expect100-timeout", ...CURL_FORM_FLAGS, "--ftp-account",
  "--ftp-alternative-to-user", "--ftp-method", "-P", "--ftp-port", "--ftp-ssl-ccc-mode",
  "--happy-eyeballs-timeout-ms", "--haproxy-clientip", "-H", "--header", "-h", "--help", "--hostpubmd5",
  "--hostpubsha256", "--hsts", "--interface", "--ipfs-gateway", "--keepalive-time", "--key",
  "--key-type", "--krb", "--libcurl", "--limit-rate", "--local-port", "--login-options", "--mail-auth",
  "--mail-from", "--mail-rcpt", "--max-filesize", "--max-redirs", "-m", "--max-time", "--netrc-file",
  "--noproxy", "--oauth2-bearer", "-o", "--output", "--output-dir", "--parallel-max", "--pass",
  "--pinnedpubkey", "--preproxy", "--proto", "--proto-default", "--proto-redir", "-x", "--proxy",
  "--proxy-cacert", "--proxy-capath", "--proxy-cert", "--proxy-cert-type", "--proxy-ciphers",
  "--proxy-crlfile", "--proxy-header", "--proxy-key", "--proxy-key-type", "--proxy-pass",
  "--proxy-pinnedpubkey", "--proxy-service-name", "--proxy-tls13-ciphers", "--proxy-tlsauthtype",
  "--proxy-tlspassword", "--proxy-tlsuser", "-U", "--proxy-user", "--proxy1.0", "--pubkey", "-Q", "--quote",
  "--random-file", "-r", "--range", "--rate", "-e", "--referer", "-X", "--request", "--request-target",
  "--resolve", "--retry", "--retry-delay", "--retry-max-time", "--sasl-authzid", "--service-name", "--socks4",
  "--socks4a", "--socks5", "--socks5-gssapi-service", "--socks5-hostname", "-Y", "--speed-limit", "-y",
  "--speed-time", "--stderr", "-t", "--telnet-option", "--tftp-blksize", "-z", "--time-cond", "--tls-max",
  "--tls13-ciphers", "--tlsauthtype", "--tlspassword", "--tlsuser", "--trace", "--trace-ascii",
  "--trace-config", "--unix-socket", "-T", "--upload-file", "--url", "--url-query", "-u", "--user", "-A",
  "--user-agent", "--variable", "-w", "--write-out",
]);

function inspectCurlCommand(argv, source, result) {
  let i = 0;
  while (i < argv.length) {
    const urls = [];
    let explicitMethod = null;
    let hasData = false;
    let hasForm = false;
    let useGet = false;
    const uploads = [];
    while (i < argv.length) {
      const arg = argv[i++];
      if (arg === "--") {
        while (i < argv.length) urls.push(argv[i++]);
        break;
      }
      if (!arg.startsWith("-")) {
        urls.push(arg);
        continue;
      }

      let flag;
      let value;
      if (arg.startsWith("--")) {
        const name = arg.split("=", 1)[0];
        const option = name.toLowerCase();
        if (name.length === arg.length && option === "--next") break;
        if (name.length === arg.length && (option === "--get" ||
            (name.startsWith("--no-") && option === "--no-get"))) {
          useGet = option === "--get";
          continue;
        }
        flag = option.replace(/^--expand-/, "--");
        if (!CURL_VALUE_FLAGS.has(flag)) continue;
        value = arg.length > name.length ? arg.slice(name.length + 1) : argv[i++];
      } else {
        // The first short option taking a value consumes the rest of the group.
        let j = 1;
        while (j < arg.length && arg[j] !== ":" && !CURL_VALUE_FLAGS.has(`-${arg[j]}`)) {
          if (arg[j] === "G") useGet = true;
          j += 1;
        }
        if (arg[j] === ":") break;
        if (j === arg.length) continue;
        flag = `-${arg[j]}`;
        value = arg.slice(j + 1) || argv[i++];
      }
      if (flag === "--url" && value) urls.push(value);
      else if (flag === "-X" || flag === "--request") explicitMethod = value;
      else if (flag === "-T" || flag === "--upload-file") uploads.push(!!value);
      else if (CURL_DATA_FLAGS.has(flag)) hasData = true;
      else if (CURL_FORM_FLAGS.has(flag)) hasForm = true;
    }

    const method = hasForm || (hasData && !useGet) ? "POST" : "GET";
    // curl pairs upload options and destinations in order, even when an empty filename skips a destination.
    for (const [index, url] of urls.entries()) {
      inspectCurlUrl(url, explicitMethod || (uploads[index] ? "PUT" : method), source, result);
    }
  }
}

function inspectCurlUrl(url, method, source, result) {
  // Keep ${...} intact so a Bash prefix operator does not start a URL fragment.
  const parts = /^(?:https?:\/\/)?([^/?#]+)(\/(?:\$\{[^}]*\}|[^?#])*)/i.exec(url);
  if (!parts) return;
  const [, authority, path] = parts;
  let hostname;
  try {
    hostname = new URL(`https://${authority}`).hostname;
  } catch {
    return;
  }
  if (hostname.replace(/\.$/, "") !== "api.github.com") return;
  lookupRestEndpoint(method, path, `curl ${method} api.github.com${path}`, source, result);
}

function inspectShellSource(script, source, readRepoFile, visited, result) {
  for (const { tokens, inputs } of tokenizeShellCommands(script)) {
    let start = 0;
    while (start < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start])) start += 1;
    while (start < tokens.length && ["then", "do", "else", "if", "elif", "!"].includes(tokens[start])) start += 1;
    const cmd = tokens.slice(start);
    if (!cmd.length) continue;

    if (cmd[0] === "gh") {
      inspectGhCommand(cmd.slice(1), source, result);
    } else if (cmd[0] === "git") {
      const sub = cmd.slice(1).find((arg) => !arg.startsWith("-"));
      if (sub === "push") result.calls.push({ call: "git push", source, need: NEED("contents", "write") });
      else if (sub === "fetch" || sub === "ls-remote") result.calls.push({ call: `git ${sub}`, source, need: NEED("contents", "read") });
    } else if (cmd[0] === "curl") {
      inspectCurlCommand(cmd.slice(1), source, result);
    }

    for (const tok of cmd.concat(inputs)) {
      const m = /(?:^|\/)((?:\.github\/scripts|scripts)\/[\w.-]+\.(?:cjs|mjs|js|sh|py))$/.exec(tok.replace(/^\.\//, ""));
      if (m) inspectRepoScript(m[1], readRepoFile, visited, result);
    }
  }
}

function extractStringArrayLiteral(expr) {
  const trimmed = expr.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  return [...trimmed.slice(1, -1).matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

function inspectJsSource(rawSource, source, baseDir, readRepoFile, visited, result) {
  const code = stripJsComments(rawSource);

  for (const m of code.matchAll(/\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)/g)) {
    inspectRepoScript(normalize(join(baseDir, m[1])).replace(/\\/g, "/"), readRepoFile, visited, result);
  }
  for (const m of code.matchAll(/["']((?:\.github\/scripts|scripts)\/[\w.-]+\.(?:cjs|mjs|js|sh|py))["']/g)) {
    inspectRepoScript(m[1], readRepoFile, visited, result);
  }

  for (const m of code.matchAll(/\bgithub\.rest\b(\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+)?/g)) {
    if (!m[1]) { result.unknown.push(`github.rest (${source}): dynamic or incomplete github.rest access`); continue; }
    const key = m[1].slice(1);
    const need = REST_PERMISSIONS[key];
    if (!need) result.unknown.push(`github.rest.${key} (${source}): add to REST_PERMISSIONS`);
    else result.calls.push({ call: `github.rest.${key}`, source, need });
  }

  for (const m of code.matchAll(/\bgithub\.request\s*\(\s*([^,\n)]+)/g)) {
    const lit = /^["'`]([A-Z]+)\s+([^"'`]+)["'`]$/.exec(m[1].trim());
    if (!lit) result.unknown.push(`github.request (${source}): unanalyzable route ${m[1].trim()}`);
    else lookupRestEndpoint(lit[1], lit[2], `github.request(${lit[1]} ${lit[2]})`, source, result);
  }

  for (const m of code.matchAll(/\bgithub\.paginate\s*\(\s*([^,\n)]+)/g)) {
    const first = m[1].trim();
    if (/^github\.rest\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/.test(first)) continue;
    const lit = /^["'`]([A-Z]+)\s+([^"'`]+)["'`]$/.exec(first);
    if (lit) lookupRestEndpoint(lit[1], lit[2], `github.paginate(${lit[1]} ${lit[2]})`, source, result);
    else result.unknown.push(`github.paginate (${source}): unanalyzable target ${first}`);
  }

  const graphqlDefs = new Map();
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:`([^`]*)`|"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/g)) {
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    if (/^\s*(?:query|mutation|subscription)\b/.test(val)) graphqlDefs.set(m[1], val);
  }

  for (const m of code.matchAll(/\bgithub\.graphql\s*\(\s*(`[^`]*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,\n)]+)/g)) {
    const arg = m[1].trim();
    if (/^[`'"]/.test(arg)) parseGraphqlDocument(arg.slice(1, -1), source, result);
    else if (graphqlDefs.has(arg)) parseGraphqlDocument(graphqlDefs.get(arg), source, result);
    else {
      const enclosing = [
        ...code.slice(0, m.index).matchAll(/(?:\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)|\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?)\s*\(([^)]*)\)/g),
      ].at(-1);
      const fnName = enclosing?.[1] ?? enclosing?.[2];
      const paramIndex = enclosing ? enclosing[3].split(",").map((p) => p.trim()).indexOf(arg) : -1;
      if (!fnName || paramIndex === -1) { result.unknown.push(`github.graphql(${arg}) (${source}): could not resolve query string`); continue; }
      let resolved = 0;
      for (const call of code.matchAll(new RegExp(`(?<!function\\s)\\b${fnName}\\s*\\(([^)]*)\\)`, "g"))) {
        const passed = call[1].split(",").map((p) => p.trim())[paramIndex];
        if (!passed) continue;
        resolved += 1;
        if (/^[`'"]/.test(passed)) parseGraphqlDocument(passed.slice(1, -1), source, result);
        else if (graphqlDefs.has(passed)) parseGraphqlDocument(graphqlDefs.get(passed), source, result);
        else result.unknown.push(`github.graphql via ${fnName}(${passed}) (${source}): could not resolve query`);
      }
      if (!resolved) result.unknown.push(`github.graphql via ${fnName} (${source}): no resolvable call sites`);
    }
  }

  for (const m of code.matchAll(/\b(?:execFileSync|execFile|spawnSync|spawn|run)\s*\(\s*["']gh["']\s*,\s*(\[[^\]]*\]|[^,\n)]+)/g)) {
    const rawArg = m[1].trim();
    const spread = /^\[\s*\.\.\.([A-Za-z_$][A-Za-z0-9_$]*)/.exec(rawArg);
    const ident = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawArg) ? rawArg : null;
    const varName = spread?.[1] ?? ident;
    const argv = varName
      ? (() => {
          const def = [...code.slice(0, m.index).matchAll(new RegExp(`\\b(?:const|let|var)\\s+${varName}\\s*=\\s*(\\[[^\\]]*\\])`, "g"))].at(-1);
          return def ? extractStringArrayLiteral(def[1]) : null;
        })()
      : extractStringArrayLiteral(rawArg);
    if (!argv?.length) result.unknown.push(`gh ${rawArg} (${source}): could not resolve gh arguments`);
    else inspectGhCommand(argv, source, result);
  }
  for (const m of code.matchAll(/\b(?:execSync|exec)\s*\(\s*["'`](gh\b[^"'`]*)["'`]/g)) {
    inspectShellSource(m[1], source, readRepoFile, visited, result);
  }

  for (const m of code.matchAll(/\bgit\s*\(\s*["'](push|fetch|ls-remote)["']|\b(?:execFileSync|spawnSync|run)\s*\(\s*["']git["']\s*,\s*\[\s*["'](push|fetch|ls-remote)["']/g)) {
    const sub = m[1] ?? m[2];
    result.calls.push({ call: `git ${sub}`, source, need: NEED("contents", sub === "push" ? "write" : "read") });
  }

  for (const m of code.matchAll(/https:\/\/api\.github\.com\/([^"'`\s)]+)/g)) {
    const method = /\b(GET|POST|PUT|PATCH|DELETE)\b/i.exec(code.slice(Math.max(0, m.index - 80), m.index))?.[1] ?? "GET";
    lookupRestEndpoint(method, m[1], `api.github.com/${m[1]}`, source, result);
  }
}

function slicePythonSymbols(rawSource, requestedNames) {
  const blocks = new Map();
  const lines = rawSource.split("\n");
  for (let i = 0; i < lines.length; ) {
    const def = /^(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b|^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i]);
    if (!def) { i += 1; continue; }
    const name = def[1] ?? def[2];
    const start = i;
    i += 1;
    while (i < lines.length && (lines[i].trim() === "" || /^[ \t)]/.test(lines[i]))) i += 1;
    blocks.set(name, lines.slice(start, i).join("\n"));
  }
  const seen = new Set();
  const queue = [...requestedNames];
  const parts = [];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name) || !blocks.has(name)) continue;
    seen.add(name);
    const block = blocks.get(name);
    parts.push(block);
    for (const ref of block.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      if (!seen.has(ref[1]) && blocks.has(ref[1])) queue.push(ref[1]);
    }
  }
  return parts.join("\n");
}

function inspectPythonSource(rawSource, source, baseDir, readRepoFile, visited, result, symbols = null) {
  const code = (symbols ? slicePythonSymbols(rawSource, symbols) : rawSource).replace(/^\s*#.*$/gm, "");
  for (const m of code.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
    const sibling = normalize(join(baseDir, `${m[1]}.py`)).replace(/\\/g, "/");
    if (readRepoFile(sibling) !== null) inspectRepoScript(sibling, readRepoFile, visited, result);
  }
  for (const m of code.matchAll(/^\s*from\s+([A-Za-z_][A-Za-z0-9_]*)\s+import\s+([^\n]+)/gm)) {
    const sibling = normalize(join(baseDir, `${m[1]}.py`)).replace(/\\/g, "/");
    const content = readRepoFile(sibling);
    if (content === null) continue;
    const rawList = m[2].replace(/[()]/g, "").trim();
    if (rawList === "*") {
      inspectRepoScript(sibling, readRepoFile, visited, result);
      continue;
    }
    const names = rawList.split(",").map((part) => part.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    const key = `${sibling}#${names.sort().join(",")}`;
    if (visited.has(key)) continue;
    visited.add(key);
    inspectPythonSource(content, sibling, dirname(sibling), readRepoFile, visited, result, names);
  }
  for (const m of code.matchAll(/["']https:\/\/api\.github\.com\/([^"'\s]+)["']/g)) {
    const method = /["'](GET|POST|PUT|PATCH|DELETE)["']/.exec(code.slice(Math.max(0, m.index - 40), m.index))?.[1];
    if (!method) result.unknown.push(`api.github.com/${m[1]} (${source}): could not determine HTTP method`);
    else lookupRestEndpoint(method, m[1], `${method} api.github.com/${m[1]}`, source, result);
  }
  for (const m of code.matchAll(/\[\s*["']gh["']\s*,([^\]]*)\]/g)) {
    const argv = extractStringArrayLiteral(`[${m[1]}]`);
    if (!argv?.length) result.unknown.push(`gh subprocess (${source}): could not resolve arguments`);
    else inspectGhCommand(argv, source, result);
  }
}

function inspectRepoScript(relPath, readRepoFile, visited, result) {
  const clean = relPath.replace(/^\.\//, "");
  if (visited.has(clean)) return;
  visited.add(clean);
  const content = readRepoFile(clean);
  if (content === null) { result.unknown.push(`${clean}: referenced script not found`); return; }
  const baseDir = dirname(clean);
  if (/\.(?:cjs|mjs|js)$/.test(clean)) inspectJsSource(content, clean, baseDir, readRepoFile, visited, result);
  else if (clean.endsWith(".sh")) inspectShellSource(content, clean, readRepoFile, visited, result);
  else if (clean.endsWith(".py")) inspectPythonSource(content, clean, baseDir, readRepoFile, visited, result);
}

function inspectSteps(block, source, readRepoFile, visited, result) {
  for (const step of parseStepList(block)) {
    if (step.uses) {
      if (step.uses.startsWith("./")) {
        const actionPath = `${step.uses.replace(/^\.\//, "").replace(/\/$/, "")}/action.yml`;
        if (!visited.has(actionPath)) {
          visited.add(actionPath);
          const actionText = readRepoFile(actionPath);
          if (actionText === null) result.unknown.push(`${step.uses} (${source}): local action not found`);
          else inspectSteps(actionText.replace(/^\s*#.*\n/gm, ""), actionPath, readRepoFile, visited, result);
        }
      } else if (!step.uses.startsWith("docker://")) {
        const actionName = step.uses.split("@")[0];
        const resolver = ACTION_PERMISSIONS[actionName];
        if (!resolver) result.unknown.push(`${actionName} (${source}): add to ACTION_PERMISSIONS`);
        else for (const need of resolver(step.with)) result.calls.push({ call: actionName, source, need });
        if (actionName === "actions/github-script" && step.with.script) {
          inspectJsSource(step.with.script, source, ".", readRepoFile, visited, result);
        }
      }
    }
    if (step.run) inspectShellSource(step.run, source, readRepoFile, visited, result);
  }
}

function defaultReadRepoFile(relPath) {
  const full = join(repoRoot, relPath);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

function checkWorkflowPermissions(file, text, readRepoFile = defaultReadRepoFile) {
  const topPermissions = parsePermissionsBlock(text.split(/^jobs:\n/m)[0], 0);
  const findings = [];
  const jobReports = {};

  for (const [name, block] of Object.entries(jobs(text))) {
    if (/^ {4}uses: /m.test(header(block))) continue;
    const jobPermissions = parsePermissionsBlock(header(block), 4);
    const granted = jobPermissions !== null ? jobPermissions : topPermissions;
    const result = { calls: [], unknown: [] };
    inspectSteps(block, `${file}:${name}`, readRepoFile, new Set(), result);

    const missing = [];
    for (const unknown of result.unknown) findings.push(`${file} ${name}: unknown GitHub call ${unknown}`);
    for (const { call, source, need } of result.calls) {
      if (!grantsRequirement(granted, need)) {
        const msg = `${file} ${name}: ${call} (${source}) requires ${formatRequirement(need)}, granted ${formatGranted(granted)}`;
        missing.push(msg);
        findings.push(msg);
      }
    }
    jobReports[name] = { granted, calls: result.calls, missing, unknown: result.unknown };
  }

  return { findings, jobReports };
}

for (const { file, text } of workflows) {
  test(`${file}: every job grants every GitHub permission its scripts and actions need`, () => {
    const { findings } = checkWorkflowPermissions(file, text);
    assert.deepEqual(findings, [], findings.join("\n"));
  });
}

test("permission check rejects unknown GitHub calls instead of passing them", () => {
  const fakeScript = (body) => (path) => (path === ".github/scripts/probe.cjs" ? body : null);
  const withScript = `permissions:\n  contents: read\njobs:\n  run:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd\n        with:\n          script: |\n            require('./.github/scripts/probe.cjs');\n`;

  for (const [label, script, expected] of [
    ["REST method", "github.rest.checks.create({ owner, repo });", /github\.rest\.checks\.create/],
    ["GraphQL field", "const Q = `query { repository { vulnerabilityAlerts { totalCount } } }`; github.graphql(Q);", /vulnerabilityAlerts/],
    ["GraphQL mutation", "github.graphql(`mutation { addComment(input: {}) { clientMutationId } }`);", /mutation addComment/],
    ["gh subcommand", 'run("gh", ["workflow", "run", "release.yml"]);', /gh workflow run/],
    ["dynamic gh args", 'run("gh", unknownArgs);', /could not resolve gh arguments/],
  ]) {
    const { findings } = checkWorkflowPermissions("probe.yml", withScript, fakeScript(script));
    assert.equal(findings.length, 1, `expected failure for unknown ${label}`);
    assert.match(findings[0], /unknown GitHub call/);
    assert.match(findings[0], expected);
  }
  const directGhPr = `permissions:\n  pull-requests: read\njobs:\n  run:\n    steps:\n      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd\n        with:\n          script: require('./.github/scripts/probe.cjs');\n`;
  assert.deepEqual(
    checkWorkflowPermissions("probe.yml", directGhPr, fakeScript('run("gh", ["pr", "list", "--state", "open"]);')).findings,
    [],
  );

  for (const [label, yaml] of [
    ["gh api path", `permissions:\n  contents: read\njobs:\n  run:\n    steps:\n      - run: gh api repos/$GITHUB_REPOSITORY/deployments\n`],
    ["third-party action", `permissions:\n  contents: read\njobs:\n  run:\n    steps:\n      - uses: example/unknown-action@0123456789abcdef0123456789abcdef01234567\n`],
  ]) {
    const { findings } = checkWorkflowPermissions("probe.yml", yaml);
    assert.equal(findings.length, 1, `expected failure for unknown ${label}`);
    assert.match(findings[0], /unknown GitHub call/);
  }
});

function curlFindings(args, permissions = "contents: read") {
  const yaml = `permissions:\n  ${permissions}\njobs:\n  run:\n    steps:\n      - run: curl -sS ${args}\n`;
  return checkWorkflowPermissions("probe.yml", yaml).findings;
}

for (const [label, option, endpoint, permission] of [
  ["URL query", "--url-query ${query:-state=open&per_page=100}", "issues", "issues: read"],
  ["GET data", "-G -d ${query:-state=open&per_page=100}", "pulls/1", "pull-requests: read"],
  ["quoted nested default", '-G -d "${query:-${default_query:-state=open&per_page=100}}"', "pulls/1", "pull-requests: read"],
]) {
  test(`permission check keeps the curl destination after a query expansion in ${label}`, () => {
    for (const referenced of [false, true]) {
      const check = (host, grant) => {
        const command = `curl ${option} https://${host}/repos/o/r/${endpoint}`;
        const run = referenced ? "bash scripts/probe.sh" : command;
        const yaml = `permissions:\n  ${grant}\njobs:\n  run:\n    steps:\n      - run: ${run}\n`;
        return checkWorkflowPermissions("probe.yml", yaml, (path) => path === "scripts/probe.sh" ? command : null);
      };

      const denied = check("api.github.com", "contents: read");
      assert.equal(denied.findings.length, 1);
      assert.ok(denied.findings[0].includes(`requires ${permission}`), denied.findings[0]);

      const allowed = check("api.github.com", permission);
      assert.equal(allowed.jobReports.run.calls.length, 1);
      assert.deepEqual(allowed.findings, []);

      const unrelated = check("example.com", "contents: read");
      assert.equal(unrelated.jobReports.run.calls.length, 0);
      assert.deepEqual(unrelated.findings, []);
    }
  });
}

test("permission check scans the command inside a parameter default", () => {
  const command = 'echo "${revision:-$(git ls-remote origin)}"';
  const yaml = `permissions: {}\njobs:\n  run:\n    steps:\n      - run: ${command}\n`;
  const { findings } = checkWorkflowPermissions("probe.yml", yaml);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /git ls-remote.*requires contents: read/);
});

test("permission check follows Bash quote rules inside parameter defaults", () => {
  const findings = (run) => checkWorkflowPermissions("probe.yml",
    `permissions: {}\njobs:\n  run:\n    steps:\n      - run: ${run}\n`).findings;
  for (const run of [
    'echo "${ref:-\'$(git ls-remote origin)\'}"',
    'echo "${ref:-${backup:-\'$(git ls-remote origin)\'}}"',
    'echo "${!ref:-\'$(git ls-remote origin)\'}"',
  ]) {
    assert.equal(findings(run).length, 1, run);
    assert.match(findings(run)[0], /git ls-remote.*requires contents: read/);
  }
  for (const run of [
    "echo ${ref:-'$(git ls-remote origin)'}",
    "echo ${!ref:-'$(git ls-remote origin)'}",
    'echo "${ref#\'$(git ls-remote origin)\'}"',
    'echo "${ref%\'$(git ls-remote origin)\'}"',
  ]) assert.deepEqual(findings(run), [], run);
});

test("permission check accepts the Codex workflow's repository metadata GET", () => {
  const target = "https://api.github.com/repos/$TARGET_REPO";
  assert.deepEqual(curlFindings(target), []);
  for (const args of [target + "/deployments", "-X POST " + target]) {
    assert.match(curlFindings(args)[0] ?? "", /unknown GitHub call/, args);
  }
});

test("permission check reads curl calls to api.github.com and leaves other hosts alone", () => {
  const path = "/repos/o/r/pulls/1";
  const pull = `api.github.com${path}`;
  for (const args of [
    `https://${pull}`, `"https://${pull}"`, pull, `--url=https://${pull}`, `--url https://${pull}`,
    `https://api.github.com:443${path}`,
    `https://api.github.com.${path}`,
    `https://synthetic@${pull}`,
    `https://NAME:TOKEN@${pull}`,
    `--url=https://synthetic@API.GITHUB.COM.:443${path}?page=1`,
    "http://api.github.com/repos/${GITHUB_REPOSITORY}/pulls/1",
  ]) {
    const findings = curlFindings(args);
    assert.equal(findings.length, 1, args);
    assert.match(findings[0], /requires pull-requests: read/, args);
    assert.deepEqual(curlFindings(args, "pull-requests: read"), [], args);
  }
  for (const args of [
    `https://example.com/${pull}`, `https://evil-${pull}`, `https://example.com/?next=https://${pull}`,
    `https://example.com${path}`,
    `https://api.github.com.example.com${path}`,
    `--url=https://api.github.com@example.com${path}`,
    `https://NAME:TOKEN@example.com${path}`,
    `https://example.com:invalid${path}`,
  ]) {
    assert.deepEqual(curlFindings(args), [], args);
  }
});

for (const option of [
  "-d a@api.github.com/x",
  "--data-raw a@api.github.com/x",
  "-F name=a@api.github.com/x",
  "--form-string name=a@api.github.com/x",
  "--data=a@api.github.com/x",
  "-sd a@api.github.com/x",
  "-da@api.github.com/end",
  "-H 'X-Example: a@api.github.com/x'",
  "--expand-header 'X-Example: a@api.github.com/x'",
  "--expand-data-raw a@api.github.com/x",
  "--proxy-header 'X-Example: a@api.github.com/x'",
  "--trace-ascii a@api.github.com/x",
  "-w a@api.github.com/x",
  "--proxy https://synthetic@api.github.com/x",
  "-Dhd",
]) {
  test(`permission check ignores the curl option value in ${option}`, () => {
    assert.deepEqual(curlFindings(`${option} https://example.com`), []);
    const findings = curlFindings(`${option} https://api.github.com/repos/o/r/pulls/1 -X GET`);
    assert.equal(findings.length, 1);
    assert.match(findings[0], /requires pull-requests: read/);
  });
}

test("permission check infers POST from curl body options after a GET transfer", () => {
  const issues = "https://api.github.com/repos/o/r/issues";
  for (const body of [
    "-dname=test", "-sSd name=test", "--data=name=test", "--data-raw=name=test",
    "--data-binary=name=test", "--data-ascii name=test", "--data-urlencode name=test",
    "--expand-data-raw name=test", "--json '{}'", "-Fname=test", "--form name=test", "--form-string name=test",
  ]) {
    const args = `-G -d page=1 ${issues} --next ${body} https://api.github.com.:443/repos/o/r/issues`;
    const findings = curlFindings(args, "issues: read");
    assert.equal(findings.length, 1, body);
    assert.match(findings[0], /unknown GitHub call curl POST/, body);
    assert.deepEqual(curlFindings(`${args} -X GET`, "issues: read"), [], body);
  }
});

test("permission check treats curl long transfer options case-insensitively", () => {
  const issues = "https://api.github.com/repos/o/r/issues";
  for (const get of ["-G -d page=1", "-X GET"]) {
    const args = `${get} https://example.com --NEXT -d title=fixture ${issues}`;
    assert.match(curlFindings(args, "issues: read")[0] ?? "", /unknown GitHub call curl POST/);
  }
  assert.deepEqual(curlFindings(`-d page=1 --GET ${issues}`, "issues: read"), []);
  for (const reset of ["--no-get", "--no-GeT"]) {
    assert.match(curlFindings(`--get ${reset} -d title=fixture ${issues}`, "issues: read")[0] ?? "",
      /unknown GitHub call curl POST/);
  }
});

test("permission check infers PUT from a curl upload unless -X overrides it", () => {
  const issues = "https://api.github.com/repos/o/r/issues";
  for (const upload of ["-T body.json", "-Tbody.json", "-sST body.json", "--upload-file body.json", "--upload-file=body.json", "-G -T body.json"]) {
    const findings = curlFindings(`${upload} ${issues}`, "issues: read");
    assert.equal(findings.length, 1, upload);
    assert.match(findings[0], /unknown GitHub call curl PUT/, upload);
    assert.deepEqual(curlFindings(`${upload} ${issues} -X GET`, "issues: read"), [], upload);
    assert.deepEqual(curlFindings(`-X GET ${upload} ${issues}`, "issues: read"), [], upload);
  }
  // The upload belongs to its own transfer only.
  assert.deepEqual(curlFindings(`-T body.json https://example.com --next ${issues}`, "issues: read"), []);
  assert.deepEqual(curlFindings(`-T body.json https://example.com ${issues}`, "issues: read"), []);
  assert.deepEqual(curlFindings(`https://example.com ${issues} -T body.json`, "issues: read"), []);
  assert.deepEqual(curlFindings(`-T body.json -T '' https://example.com ${issues}`, "issues: read"), []);
  for (const skip of ["-T ''", "--upload-file="]) {
    const findings = curlFindings(`${skip} -T body.json https://example.com ${issues}`, "issues: read");
    assert.equal(findings.length, 1, skip);
    assert.match(findings[0], /unknown GitHub call curl PUT/, skip);
  }
});

for (const query of ["-G -dpage=1", "-dpage=1 --get", "-Gdpage=1", "-G --expand-data-raw a@api.github.com/x"]) {
  test(`permission check treats curl ${query} as a GET`, () => {
    const args = `${query} https://api.github.com/repos/o/r/issues`;
    assert.deepEqual(curlFindings(args, "issues: read"), []);
    assert.match(curlFindings(args)[0], /requires issues: read/);
  });
}

for (const redirect of [
  ">a@api.github.com/x",
  "> a@api.github.com/x",
  '&>"a@api.github.com/x"',
  "< a@api.github.com/x",
  '-o "123"> a@api.github.com/x',
]) {
  test(`permission check ignores the curl redirection target in ${redirect}`, () => {
    assert.deepEqual(curlFindings(`https://example.com ${redirect}`), []);
    const findings = curlFindings(`${redirect} https://api.github.com:443/repos/o/r/pulls/1`);
    assert.equal(findings.length, 1);
    assert.match(findings[0], /requires pull-requests: read/);
  });
}

for (const option of ["-o >(cat)", "--output >(cat)", "-D >(cat)", "-K <(cat)", '-o >(echo "$(cat)")']) {
  test(`permission check keeps the curl URL after process substitution in ${option}`, () => {
    const url = "https://api.github.com/repos/o/r/pulls/1";
    for (const target of [url, `--url=${url}`]) {
      const args = `${option} ${target}`;
      const findings = curlFindings(args);
      assert.equal(findings.length, 1, args);
      assert.match(findings[0], /requires pull-requests: read/, args);
      assert.deepEqual(curlFindings(args, "pull-requests: read"), [], args);
    }
  });
}

for (const [command, permission] of [
  ["curl https://api.github.com/repos/o/r/pulls/1", "pull-requests: read"],
  ["git fetch", "contents: read"],
]) {
  test(`permission check preserves the command after a nested substitution: ${command}`, () => {
    const yaml = (grant) => `permissions:
  ${grant}
jobs:
  run:
    steps:
      - run: |-
          cat <(echo "$(date)")
          ${command}`;
    assert.deepEqual(checkWorkflowPermissions("probe.yml", yaml(permission)).findings, []);
    const { findings } = checkWorkflowPermissions("probe.yml", yaml("issues: read"));
    assert.equal(findings.length, 1);
    assert.ok(findings[0].includes(`requires ${permission}`), findings[0]);
  });
}

for (const repo of ["${url#https://github.com/}", "${url##https://github.com/}"]) {
  test(`permission check preserves Bash prefix removal in curl repository ${repo}`, () => {
    const path = `/repos/${repo}/issues`;
    for (const args of [`"https://api.github.com${path}"`, `--url="https://synthetic@api.github.com.:443${path}#details"`]) {
      assert.deepEqual(curlFindings(args, "issues: read"), [], args);
      assert.match(curlFindings(args)[0], /requires issues: read/, args);
    }
  });
}

for (const separator of ["--next", "-:", "-s:", "-sS:", "-v:", "& curl"]) {
  const issues = "https://api.github.com/repos/o/r/issues";
  test(`permission check reports an unknown curl POST before ${separator} GET`, () => {
    const args = `-X POST ${issues} ${separator} -X GET https://example.com`;
    const findings = curlFindings(args, "issues: read");
    assert.equal(findings.length, 1);
    assert.match(findings[0], /unknown GitHub call curl POST/);
  });

  test(`permission check accepts an authorized curl GET before ${separator} POST`, () => {
    const args = `-X GET ${issues} ${separator} -X POST https://example.com`;
    assert.deepEqual(curlFindings(args, "issues: read"), []);
  });
}

test("permission check treats data as a query when the next curl transfer uses GET", () => {
  const issues = "https://api.github.com/repos/o/r/issues";
  for (const query of ["-G -d page=2", "-d page=2 --get", "-sSG -d page=2"]) {
    const args = `-X GET ${issues} --next ${query} ${issues}`;
    assert.deepEqual(curlFindings(args, "issues: read"), [], args);
    const findings = curlFindings(args);
    assert.equal(findings.length, 2, args);
    for (const finding of findings) assert.match(finding, /requires issues: read/, args);
  }
});

test("permission check reports both a curl POST with data and the next GET's missing grant", () => {
  const post = "-X POST -d title=example https://api.github.com/repos/o/r/issues";
  const get = "-X GET https://api.github.com:443/repos/o/r/pulls/1";
  const findings = curlFindings(`${post} --next ${get}`, "issues: read");
  assert.equal(findings.length, 2);
  assert.match(findings[0], /unknown GitHub call curl POST/);
  assert.match(findings[1], /requires pull-requests: read/);
});

test("permission check reaches the last curl URL after a long argument list in a script", () => {
  const script = `curl -- ${"x ".repeat(130000)}https://api.github.com/repos/o/r/pulls/1`;
  const findings = (permissions) => {
    const yaml = `permissions:\n  ${permissions}\njobs:\n  run:\n    steps:\n      - run: bash scripts/probe.sh\n`;
    return checkWorkflowPermissions("probe.yml", yaml, (path) => path === "scripts/probe.sh" ? script : null).findings;
  };
  assert.deepEqual(findings("pull-requests: read"), []);
  assert.match(findings("contents: read")[0], /requires pull-requests: read/);
});

test("permission check covers both curl destinations regardless of their order", () => {
  const issues = "https://api.github.com:443/repos/o/r/issues";
  const pull = "https://api.github.com/repos/o/r/pulls/1";
  for (const args of [`${issues} ${pull}`, `${pull} ${issues}`, `--url=${issues} --url ${pull}`]) {
    const findings = curlFindings(args, "issues: read");
    assert.equal(findings.length, 1, args);
    assert.match(findings[0], /requires pull-requests: read/, args);
    assert.match(curlFindings(args, "pull-requests: read")[0], /requires issues: read/, args);
    assert.deepEqual(curlFindings(args, "issues: read\n  pull-requests: read"), [], args);
  }
});

test("permission check enforces job-level replacement, write vs read, and Python symbol imports", () => {
  const replaced = `permissions:\n  contents: read\n  statuses: read\njobs:\n  run:\n    permissions:\n      contents: read\n    steps:\n      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd\n        with:\n          script: await github.rest.repos.getCombinedStatusForRef({ owner, repo, ref });\n`;
  assert.match(checkWorkflowPermissions("probe.yml", replaced).findings[0] ?? "", /requires statuses: read/);

  const downgraded = `permissions:\n  contents: read\njobs:\n  run:\n    steps:\n      - run: gh release edit v1.0.0 --draft=false\n`;
  assert.match(checkWorkflowPermissions("probe.yml", downgraded).findings[0] ?? "", /requires contents: write/);

  const pyWorkflow = `permissions:\n  contents: read\njobs:\n  run:\n    steps:\n      - run: python3 .github/scripts/entry.py\n`;
  const helper = `CF = "https://api.cloudflare.com"\ndef safe():\n    return CF\ndef pr_state(repo, n, tok):\n    return http("GET", f"https://api.github.com/repos/{repo}/pulls/{n}", tok)\n`;
  const files = (entry) => (p) => (p === ".github/scripts/entry.py" ? entry : p === ".github/scripts/helper.py" ? helper : null);
  assert.deepEqual(checkWorkflowPermissions("probe.yml", pyWorkflow, files("from helper import safe\n")).findings, []);
  assert.match(
    checkWorkflowPermissions("probe.yml", pyWorkflow, files("from helper import pr_state\n")).findings[0] ?? "",
    /requires pull-requests: read/,
  );
  assert.match(
    checkWorkflowPermissions("probe.yml", pyWorkflow, files("import helper\n")).findings[0] ?? "",
    /requires pull-requests: read/,
  );
});

test("release.yml: removing or downgrading any single granted permission fails the check", () => {
  const { text } = workflows.find(({ file }) => file === "release.yml");
  const { findings, jobReports } = checkWorkflowPermissions("release.yml", text);
  assert.deepEqual(findings, [], findings.join("\n"));

  const allJobs = jobs(text);
  for (const [name, report] of Object.entries(jobReports)) {
    const jobBlock = allJobs[name];
    for (const [scope, level] of Object.entries(report.granted ?? {})) {
      if (level === "none") continue;
      const linePattern = new RegExp(`^ {6}${scope}: ${level}\\n`, "m");
      assert.match(jobBlock, linePattern, `release.yml ${name}: ${scope}: ${level} must be declared on the job`);
      const mutatedBlock = jobBlock.replace(linePattern, level === "write" ? `      ${scope}: read\n` : "");
      const mutatedText = text.replace(jobBlock, mutatedBlock);
      const result = checkWorkflowPermissions("release.yml", mutatedText);
      assert.ok(
        result.findings.length > 0,
        `release.yml ${name}: removing or downgrading ${scope}: ${level} did not fail the check`,
      );
    }
  }
});
