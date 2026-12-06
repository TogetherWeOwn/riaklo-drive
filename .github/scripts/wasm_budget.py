#!/usr/bin/env python3
"""Deterministic gzip size budget for shipped Worker wasm artifacts.

A free, offline check (no network, no AI). The budget file records the gzip -9
size of each shipped artifact. `check` fails when a build grows more than
`tolerance_percent` over its budget; `update` rewrites the budget from the
current build and runs only when a person asks for it.

Exit codes: 0 pass, 1 over budget, 2 unusable input (fails closed).
"""

import argparse
import gzip
import json
import math
import os
import sys
import tempfile
from fractions import Fraction
from pathlib import Path, PurePosixPath

DEFAULT_BUDGET = ".github/wasm-budget.json"
UPDATE_COMMAND = "python3 -B .github/scripts/wasm_budget.py update"
MAX_TOLERANCE = 50

BUDGET_KEYS = {"tolerance_percent", "artifacts"}
ARTIFACT_KEYS = {"path", "gzip_bytes"}


class BudgetError(Exception):
    """Unusable budget file, artifact or arguments. Maps to exit code 2."""


def gzip_size(data):
    """Deterministic gzip -9 size: fixed level and a zero header mtime."""
    return len(gzip.compress(data, compresslevel=9, mtime=0))


def _reject_constant(name):
    raise BudgetError(f"budget file contains the non-finite number {name}")


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def load_budget(path):
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError as error:
        raise BudgetError(f"cannot read budget file {path}: {error}") from error
    try:
        budget = json.loads(text, parse_constant=_reject_constant)
    except ValueError as error:
        raise BudgetError(f"budget file {path} is not valid JSON: {error}") from error
    return validate_budget(budget, path)


def validate_budget(budget, label):
    if not isinstance(budget, dict):
        raise BudgetError(f"budget file {label} must be a JSON object")
    unknown = sorted(set(budget) - BUDGET_KEYS)
    if unknown:
        raise BudgetError(f"budget file {label} has unknown keys: {', '.join(unknown)}")
    missing = sorted(BUDGET_KEYS - set(budget))
    if missing:
        raise BudgetError(f"budget file {label} is missing keys: {', '.join(missing)}")

    tolerance = budget["tolerance_percent"]
    if isinstance(tolerance, bool) or not isinstance(tolerance, (int, float)):
        raise BudgetError(f"tolerance_percent in {label} must be a number")
    if not 0 <= tolerance <= MAX_TOLERANCE:
        raise BudgetError(f"tolerance_percent in {label} must be between 0 and {MAX_TOLERANCE}, got {tolerance}")

    artifacts = budget["artifacts"]
    if not isinstance(artifacts, dict) or not artifacts:
        raise BudgetError(f"artifacts in {label} must be a non-empty object")
    for name, entry in artifacts.items():
        if not isinstance(entry, dict):
            raise BudgetError(f"artifact {name!r} in {label} must be an object")
        unknown = sorted(set(entry) - ARTIFACT_KEYS)
        if unknown:
            raise BudgetError(f"artifact {name!r} in {label} has unknown keys: {', '.join(unknown)}")
        missing = sorted(ARTIFACT_KEYS - set(entry))
        if missing:
            raise BudgetError(f"artifact {name!r} in {label} is missing keys: {', '.join(missing)}")
        path = entry["path"]
        if not isinstance(path, str) or not path:
            raise BudgetError(f"artifact {name!r} path in {label} must be a non-empty string")
        parts = PurePosixPath(path)
        if parts.is_absolute() or ".." in parts.parts:
            raise BudgetError(f"artifact {name!r} path {path!r} must stay inside the repository")
        if not _is_int(entry["gzip_bytes"]) or entry["gzip_bytes"] <= 0:
            raise BudgetError(f"artifact {name!r} gzip_bytes in {label} must be a positive integer")
    return budget


def parse_overrides(values, budget):
    overrides = {}
    for value in values:
        name, separator, path = value.partition("=")
        if not separator or not name or not path:
            raise BudgetError(f"--artifact expects name=path, got {value!r}")
        if name not in budget["artifacts"]:
            known = ", ".join(sorted(budget["artifacts"]))
            raise BudgetError(f"--artifact {name!r} is not in the budget file (known: {known})")
        overrides[name] = Path(path)
    return overrides


def measure(name, path):
    """Return the gzip size of a built artifact, failing closed if it is unusable."""
    fix = f"build it first, then run `{UPDATE_COMMAND}` only if the new size is intended"
    if not path.is_file():
        raise BudgetError(f"artifact {name}: missing build output {path}; {fix}")
    try:
        data = path.read_bytes()
    except OSError as error:
        raise BudgetError(f"artifact {name}: cannot read {path}: {error}") from error
    if not data:
        raise BudgetError(f"artifact {name}: build output {path} is empty; {fix}")
    return gzip_size(data)


def tolerance_fraction(budget):
    # str() keeps 2.5 exact instead of its binary float expansion.
    return Fraction(str(budget["tolerance_percent"]))


def limit_bytes(budget_bytes, tolerance):
    """Largest passing size: floor(budget * (100 + tolerance) / 100), exact."""
    return math.floor(Fraction(budget_bytes) * (100 + tolerance) / 100)


def below_floor(actual, budget_bytes, tolerance):
    """True when the build is more than the tolerance below budget."""
    return Fraction(actual) * 100 < Fraction(budget_bytes) * (100 - tolerance)


def format_delta(actual, budget_bytes):
    """Signed percentage with three decimals, rounded away from zero."""
    delta = actual - budget_bytes
    milli = -(-abs(delta) * 100_000 // budget_bytes)
    sign = "-" if delta < 0 and milli else "+"
    return f"{sign}{milli // 1000}.{milli % 1000:03d}%"


def evaluate(budget, overrides, root):
    """Return (rows, errors). A row is (name, budget, actual, delta, limit, status)."""
    tolerance = tolerance_fraction(budget)
    rows = []
    errors = []
    for name, entry in budget["artifacts"].items():
        expected = entry["gzip_bytes"]
        limit = limit_bytes(expected, tolerance)
        path = overrides.get(name, root / entry["path"])
        try:
            actual = measure(name, path)
        except BudgetError as error:
            errors.append(str(error))
            rows.append((name, expected, None, "-", limit, "ERROR"))
            continue
        if actual > limit:
            status = "FAIL"
        elif below_floor(actual, expected, tolerance):
            status = "ok (under budget)"
        else:
            status = "ok"
        rows.append((name, expected, actual, format_delta(actual, expected), limit, status))
    return rows, errors


def render_table(rows, tolerance_percent):
    lines = [
        f"### Worker wasm gzip size budget (tolerance +{tolerance_percent}%)",
        "",
        "| Artifact | Budget (bytes) | Actual (bytes) | Delta | Limit (bytes) | Status |",
        "| --- | ---: | ---: | ---: | ---: | --- |",
    ]
    for name, expected, actual, delta, limit, status in rows:
        shown = "-" if actual is None else f"{actual:,}"
        lines.append(f"| {name} | {expected:,} | {shown} | {delta} | {limit:,} | {status} |")
    return "\n".join(lines) + "\n"


def write_summary(table):
    target = os.environ.get("GITHUB_STEP_SUMMARY")
    if not target:
        return
    try:
        with open(target, "a", encoding="utf-8") as handle:
            handle.write(table + "\n")
    except OSError as error:
        print(f"warning: could not write the step summary: {error}", file=sys.stderr)


def run_check(args):
    root = Path(args.root)
    budget = load_budget(root / args.budget)
    overrides = parse_overrides(args.artifact, budget)
    tolerance = tolerance_fraction(budget)
    rows, errors = evaluate(budget, overrides, root)

    table = render_table(rows, budget["tolerance_percent"])
    print(table)
    write_summary(table)

    if errors:
        for message in errors:
            print(f"error: {message}", file=sys.stderr)
        return 2

    over = [row for row in rows if row[5] == "FAIL"]
    for name, expected, actual, delta, limit, _status in over:
        print(
            f"error: artifact {name} grew to {actual:,} gzip bytes ({delta}), over the limit of "
            f"{limit:,} (budget {expected:,} + {budget['tolerance_percent']}%). Shrink the build, or if the "
            f"growth is intended rebuild and run `{UPDATE_COMMAND}` and commit the new budget.",
            file=sys.stderr,
        )
    if over:
        return 1

    for name, expected, actual, delta, _limit, status in rows:
        if status == "ok (under budget)":
            print(
                f"notice: artifact {name} is {actual:,} gzip bytes ({delta}), more than {tolerance_text(tolerance)}% "
                f"below its budget of {expected:,}. Ratchet the budget down with `{UPDATE_COMMAND}` "
                "and commit it."
            )
    print("Worker wasm size is within budget.")
    return 0


def tolerance_text(tolerance):
    return str(float(tolerance)).removesuffix(".0")


def run_update(args):
    root = Path(args.root)
    budget_path = root / args.budget
    budget = load_budget(budget_path)
    overrides = parse_overrides(args.artifact, budget)

    sizes = {}
    errors = []
    for name, entry in budget["artifacts"].items():
        try:
            sizes[name] = measure(name, overrides.get(name, root / entry["path"]))
        except BudgetError as error:
            errors.append(str(error))
    if errors:
        for message in errors:
            print(f"error: {message}", file=sys.stderr)
        print("error: the budget file was not changed", file=sys.stderr)
        return 2

    for name, entry in budget["artifacts"].items():
        previous = entry["gzip_bytes"]
        entry["gzip_bytes"] = sizes[name]
        print(f"{name}: {previous:,} -> {sizes[name]:,} gzip bytes ({format_delta(sizes[name], previous)})")

    text = json.dumps(budget, indent=2) + "\n"
    descriptor, temporary = tempfile.mkstemp(dir=budget_path.parent, prefix=".wasm-budget-", suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(temporary, budget_path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    print(f"Wrote {budget_path}")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--root",
        default=str(Path(__file__).resolve().parents[2]),
        help="repository root that budget paths resolve against (default: this checkout)",
    )
    common.add_argument("--budget", default=DEFAULT_BUDGET, help=f"budget file under --root (default: {DEFAULT_BUDGET})")
    common.add_argument(
        "--artifact",
        action="append",
        default=[],
        metavar="NAME=PATH",
        help="measure PATH instead of the budgeted path for NAME (repeatable)",
    )
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("check", parents=[common], help="fail when an artifact grows past its budget (default)")
    commands.add_parser("update", parents=[common], help="rewrite the budget from the current build")
    return parser


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or (argv[0] not in ("check", "update", "-h", "--help")):
        argv.insert(0, "check")
    args = build_parser().parse_args(argv)
    try:
        return run_update(args) if args.command == "update" else run_check(args)
    except BudgetError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
