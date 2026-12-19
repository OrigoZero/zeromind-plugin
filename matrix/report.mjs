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
const profiles = JSON.parse(readFileSync(join(here, "profiles.json"), "utf8")).profiles;
const order = profiles.map((p) => p.id);
const found = new Map(
  readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "result.json")))
    .map((name) => {
      try {
        const result = JSON.parse(readFileSync(join(dir, name, "result.json"), "utf8"));
        return [result.id, result];
      } catch (error) {
        return [name, { id: name, status: "fail", failedStep: "report", reason: `its result.json is unreadable: ${error.message}` }];
      }
    }),
);
// Every row the profiles name is reported; one whose job left no result is red.
const results = order.map((id) => {
  const profile = profiles.find((p) => p.id === id);
  return (
    found.get(id) ?? {
      id,
      tier: profile.tier,
      title: profile.title,
      status: "fail",
      failedStep: "no result",
      reason: "the row's job wrote no result (it was cancelled, timed out, or could not start); its job log says why",
    }
  );
});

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
const lastLine = (text) => (text ?? "").split("\n").filter((l) => l.trim()).at(-1)?.slice(0, 160) ?? "";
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
          : lastLine(r.reason);
  const cores = r.machine && r.machine.cores !== r.machine.wantedCores ? ` (${r.machine.cores} of ${r.machine.wantedCores} cores)` : "";
  lines.push(
    `| \`${r.id}\` | ${r.tier} | ${STATUS[r.status] ?? r.status} | ${r.failedStep ?? ""} | ${r.secondsToFirstPng !== undefined ? `${r.secondsToFirstPng} s${cores}` : ""} | ${r.hostsAsked ?? (profiles.find((p) => p.id === r.id)?.network.mode === "direct" ? "direct" : "")}${r.hostsRefused?.length ? ` (refused: ${r.hostsRefused.join(", ")})` : ""} | ${cell(why)} |`,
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
  // Every open matrix issue, read directly (the search index lags behind new issues).
  let open = [];
  try {
    open = JSON.parse(gh("issue", "list", "--state", "open", "--label", "platform-matrix", "--limit", "200", "--json", "number,title"));
  } catch (error) {
    console.error(`could not list the open matrix issues: ${error.message}`);
  }
  for (const r of results) {
    const title = `Platform matrix: ${r.id} is red`;
    const issue = open.find((i) => i.title === title);
    const body = [
      `**${r.title ?? r.id}** (\`${r.id}\`): ${STATUS[r.status] ?? r.status}${r.failedStep ? ` at \`${r.failedStep}\`` : ""}.`,
      "",
      r.knownFailure
        ? `Known failure: ${issueLink(r.knownFailure.issue)} at \`${r.knownFailure.step}\`${r.knownFailure.says ? `, saying "${r.knownFailure.says}"` : ""}.`
        : "",
      "",
      "````text",
      (r.reason ?? "").slice(-3000).replace(/@(?=\w)/g, "@\u200b"),
      "````",
      "",
      runUrl ? `Run: ${runUrl}` : "",
    ].join("\n");
    try {
      if (red(r)) {
        if (issue) gh("issue", "comment", String(issue.number), "--body", body);
        else gh("issue", "create", "--title", title, "--label", "platform-matrix", "--body", body);
      } else if (issue) {
        gh("issue", "close", String(issue.number), "--comment", `\`${r.id}\` is ${STATUS[r.status]} again.${runUrl ? ` Run: ${runUrl}` : ""}`);
      }
    } catch (error) {
      console.error(`could not update the issue of ${r.id}: ${error.message}`);
    }
  }
}
process.exitCode = results.some(red) ? 1 : 0;
