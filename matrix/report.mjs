#!/usr/bin/env node
// Gather every <dir>/<profile>/result.json into one report (Markdown on stdout,
// and report.json beside the results). With --issues and a GH token, a profile
// that is red for a reason no known failure names opens or updates one issue
// ("Platform matrix: <profile> is red"), and that issue is closed once the
// profile passes. A known failure that starts passing, or fails differently,
// counts as red.
//
//   node matrix/report.mjs <dir> [--issues --repo OWNER/NAME --run-url URL]

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dir = args[0];
const order = JSON.parse(readFileSync(join(here, "profiles.json"), "utf8")).profiles.map((p) => p.id);
const results = readdirSync(dir)
  .filter((name) => existsSync(join(dir, name, "result.json")))
  .map((name) => JSON.parse(readFileSync(join(dir, name, "result.json"), "utf8")))
  .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));

const red = (r) => r.status === "fail" || r.status === "known-changed" || r.status === "known-passes";
const STATUS = {
  pass: "pass",
  fail: "FAIL",
  known: "known failure",
  "known-changed": "FAIL (known failure changed)",
  "known-passes": "PASSES (known failure fixed?)",
};
const issueLink = (ref) => {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref ?? "");
  return m ? `[${ref}](https://github.com/${m[1]}/issues/${m[2]})` : (ref ?? "");
};
const firstLine = (text) => (text ?? "").split("\n").filter((l) => l.trim()).at(-1)?.slice(0, 160) ?? "";
const cell = (text) => String(text ?? "").replace(/\|/g, "\\|");

const lines = [
  "## Platform matrix",
  "",
  "The scripted path (install from the live line, `zero new`, `run`, `capture`, play, `capture`, `close`) in each platform's emulated machine and network. First picture: seconds from the first command to the first capture holding more than one colour.",
  "",
  "| Profile | Tier | Result | Failed step | First picture | Hosts asked | Why |",
  "|---|---|---|---|---|---|---|",
];
for (const r of results) {
  const why =
    r.status === "known"
      ? `${issueLink(r.knownFailure.issue)}: ${r.knownFailure.why}`
      : r.status === "pass"
        ? ""
        : r.status === "known-passes"
          ? `${issueLink(r.knownFailure.issue)} no longer fails here`
          : firstLine(r.reason);
  const cores = r.machine && r.machine.cores !== r.machine.wantedCores ? ` (${r.machine.cores} of ${r.machine.wantedCores} cores)` : "";
  lines.push(
    `| \`${r.id}\` | ${r.tier} | ${STATUS[r.status] ?? r.status} | ${r.failedStep ?? ""} | ${r.secondsToFirstPng !== undefined ? `${r.secondsToFirstPng} s${cores}` : ""} | ${r.hostsAsked ?? "direct"}${r.hostsRefused?.length ? ` (refused: ${r.hostsRefused.join(", ")})` : ""} | ${cell(why)} |`,
  );
}
const markdown = lines.join("\n") + "\n";
process.stdout.write(markdown);
writeFileSync(join(dir, "report.md"), markdown);
writeFileSync(join(dir, "report.json"), JSON.stringify(results, null, 2));

if (args.includes("--issues")) {
  const repo = option("--repo");
  const runUrl = option("--run-url") ?? "";
  const gh = (...argv) => execFileSync("gh", ["-R", repo, ...argv], { encoding: "utf8" }).trim();
  try {
    execFileSync("gh", ["label", "create", "platform-matrix", "-R", repo, "--color", "B60205", "--description", "A platform matrix profile is red", "--force"], { stdio: "ignore" });
  } catch {
    /* The label stays as it is. */
  }
  for (const r of results) {
    const title = `Platform matrix: ${r.id} is red`;
    const open = JSON.parse(gh("issue", "list", "--state", "open", "--label", "platform-matrix", "--search", `"${title}" in:title`, "--json", "number,title"))
      .find((i) => i.title === title);
    const body = [
      `**${r.title}** (\`${r.id}\`): ${STATUS[r.status]}${r.failedStep ? ` at \`${r.failedStep}\`` : ""}.`,
      "",
      r.knownFailure ? `Known failure: ${issueLink(r.knownFailure.issue)} at \`${r.knownFailure.step}\`, saying "${r.knownFailure.says}".` : "",
      "",
      "```",
      (r.reason ?? "").slice(-3000),
      "```",
      "",
      runUrl ? `Run: ${runUrl}` : "",
    ].join("\n");
    if (red(r)) {
      if (open) gh("issue", "comment", String(open.number), "--body", body);
      else gh("issue", "create", "--title", title, "--label", "platform-matrix", "--body", body);
    } else if (open) {
      gh("issue", "close", String(open.number), "--comment", `\`${r.id}\` is ${STATUS[r.status]} again.${runUrl ? ` Run: ${runUrl}` : ""}`);
    }
  }
}
process.exitCode = results.some(red) ? 1 : 0;
