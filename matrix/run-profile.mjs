#!/usr/bin/env node
// Run the scripted path (path.sh) in one profile's emulated machine and write
// <out>/<profile>/result.json. Containers, networks and volumes it makes are
// removed when it ends, whatever happened.
//
//   node matrix/run-profile.mjs <profile> [--out <dir>] [--cli <url or .tgz path>]
//
// Needs podman (rootless is fine) and network access for the images and the path.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pngColours } from "./png.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const id = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!id) {
  console.error("usage: run-profile.mjs <profile> [--out <dir>] [--cli <url or .tgz>]");
  process.exit(2);
}
const catalogue = JSON.parse(readFileSync(join(here, "profiles.json"), "utf8"));
const profile = catalogue.profiles.find((p) => p.id === id);
if (!profile) {
  console.error(`no profile ${id}; profiles: ${catalogue.profiles.map((p) => p.id).join(", ")}`);
  process.exit(2);
}
const out = resolve(option("--out", "matrix-results"), id);
mkdirSync(out, { recursive: true });
const cli = option("--cli", "https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/zero-cli.tgz");
const podman = process.env.PODMAN ?? "podman";
const run = (argv, opts = {}) =>
  execFileSync(podman, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20, ...opts }).trim();
const tryRun = (argv) => spawnSync(podman, argv, { encoding: "utf8" });
const say = (line) => console.log(`[${id}] ${line}`);
// What one run of the path may take: under the job's limit, so a slow row is
// stopped and reported here rather than cancelled with no report.
const PHASE_BUDGET_MS = 45 * 60 * 1000;

// Names unique to this run, so runs side by side never share anything.
const tag = `zm-${id}-${randomBytes(3).toString("hex")}`;
const made = { containers: [], networks: [], volumes: [] };

const user = profile.user === "root" ? "root" : "agent";
const home = user === "root" ? "/root" : "/home/agent";
const allowList = (allow) =>
  allow === "*" || allow === undefined
    ? ["*"]
    : allow.flatMap((entry) => (entry.startsWith("@") ? catalogue.allowlists[entry.slice(1)] : [entry]));

function image() {
  const packages = (profile.image.packages ?? []).join(" ");
  const key = createHash("sha256")
    .update(JSON.stringify([profile.image.base, profile.user, packages, readFileSync(join(here, "client.Dockerfile"), "utf8")]))
    .digest("hex")
    .slice(0, 12);
  const name = `localhost/zero-matrix-client:${key}`;
  if (tryRun(["image", "exists", name]).status !== 0) {
    say(`building ${name} from ${profile.image.base}`);
    run(["build", "-q", "-f", join(here, "client.Dockerfile"), "--build-arg", `BASE=${profile.image.base}`,
      "--build-arg", `USER_MODE=${profile.user}`, "--build-arg", `PACKAGES=${packages}`, "-t", name, here]);
  }
  return name;
}

function proxyImage() {
  const key = createHash("sha256")
    .update(readFileSync(join(here, "proxy.mjs")) + readFileSync(join(here, "proxy.Dockerfile"), "utf8"))
    .digest("hex")
    .slice(0, 12);
  const name = `localhost/zero-matrix-proxy:${key}`;
  if (tryRun(["image", "exists", name]).status !== 0) {
    say(`building ${name}`);
    run(["build", "-q", "-f", join(here, "proxy.Dockerfile"), "-t", name, here]);
  }
  return name;
}

const sizeBytes = (size) => {
  const m = /^(\d+(?:\.\d+)?)([kmg]?)$/i.exec(String(size));
  return m ? Number(m[1]) * { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()] : NaN;
};

const result = {
  id,
  tier: profile.tier,
  title: profile.title,
  source: profile.source,
  status: "fail",
  failedStep: undefined,
  reason: undefined,
  secondsToFirstPng: undefined,
  steps: [],
  hosts: undefined,
  knownFailure: profile.knownFailure,
};

async function main() {
  const clientImage = image();
  const net = profile.network;
  const cores = Math.min(profile.cpus, cpus().length);
  const memoryCap = Math.min(sizeBytes(profile.memory), totalmem() - 1024 ** 3);
  result.machine = { cores, wantedCores: profile.cpus, memoryMiB: Math.round(memoryCap / 1024 ** 2), wantedMemory: profile.memory };

  const env = [];
  let network = "podman";
  let proxyName;
  if (net.mode === "proxy") {
    network = `${tag}-int`;
    made.networks.push(network);
    run(["network", "create", "--internal", network]);
    proxyName = `${tag}-proxy`;
    const allow = allowList(net.allow).join(",");
    made.containers.push(proxyName);
    run(["run", "-d", "--name", proxyName, "--network", network, "-e", `ALLOW=${allow}`, "-e", `DENY=${(net.deny ?? []).join(",")}`,
      "-e", `TLS=${net.tls === "intercept" ? "intercept" : "none"}`, "-e", "STATE=/state", proxyImage()]);
    run(["network", "connect", "podman", proxyName]);
    const url = `http://${proxyName}:3128`;
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) env.push("-e", `${name}=${url}`);
    if (net.allProxy) env.push("-e", `ALL_PROXY=${url}`, "-e", `all_proxy=${url}`);
    if (net.noProxy) env.push("-e", `NO_PROXY=${net.noProxy}`, "-e", `no_proxy=${net.noProxy}`);
    if (net.tls === "intercept") env.push("-e", "SSL_CERT_FILE=/etc/zero-matrix/ca-bundle.pem", "-e", "NODE_EXTRA_CA_CERTS=/etc/zero-matrix/ca-bundle.pem");
  }

  const mounts = [];
  if (profile.tmpfs?.home) mounts.push("--tmpfs", `${home}:rw,size=${profile.tmpfs.home},mode=1777`);
  if (profile.tmpfs?.tmp) mounts.push("--tmpfs", `/tmp:rw,size=${profile.tmpfs.tmp},mode=1777`);
  if (profile.workspaceDisk) {
    // The working directory on a disk of its own, as the platform mounts it.
    const volume = `${tag}-workspace`;
    made.volumes.push(volume);
    run(["volume", "create", volume]);
    mounts.push("-v", `${volume}:/workspace`);
  }
  if (profile.imageUpdate) {
    const volume = `${tag}-home`;
    made.volumes.push(volume);
    run(["volume", "create", volume]);
    mounts.push("-v", `${volume}:${home}`);
  }

  const client = (phase) => {
    const name = `${tag}-client-${phase}`;
    made.containers.push(name);
    run(["run", "-d", "--name", name, "--network", network, "--cpus", String(cores), "--memory", String(memoryCap),
      ...(profile.pid1Reaps ? ["--init"] : []), ...(profile.dropCaps ?? []).flatMap((c) => ["--cap-drop", c]),
      ...mounts, ...env, "-e", `HOME=${home}`, clientImage, "sleep", "infinity"]);
    // A home folder or working directory mounted in belongs to the agent.
    if (user !== "root") run(["exec", "--user", "root", name, "chown", `${user}:${user}`, home, "/workspace"]);
    run(["cp", join(here, "path.sh"), `${name}:/usr/local/bin/zero-matrix-path`]);
    if (!/^https?:/.test(cli)) {
      run(["exec", "--user", "root", name, "mkdir", "-p", "/cli"]);
      run(["cp", resolve(cli), `${name}:/cli/zero-cli.tgz`]);
      run(["exec", "--user", "root", name, "chmod", "-R", "a+rX", "/cli"]);
    }
    if (net.mode === "proxy" && net.tls === "intercept") {
      // The client trusts the proxy's authority the way the platform hands it over.
      let pem = "";
      for (let i = 0; i < 50 && !pem; i++) {
        const read = tryRun(["exec", proxyName, "cat", "/state/ca.pem"]);
        if (read.status === 0) pem = read.stdout;
        else spawnSync("sleep", ["0.2"]);
      }
      if (!pem) throw new Error("the proxy never wrote its authority");
      writeFileSync(join(out, "proxy-ca.pem"), pem);
      run(["exec", "--user", "root", name, "mkdir", "-p", "/etc/zero-matrix"]);
      run(["cp", join(out, "proxy-ca.pem"), `${name}:/etc/zero-matrix/proxy-ca.pem`]);
      run(["exec", "--user", "root", name, "sh", "-c",
        "cat /etc/ssl/certs/ca-certificates.crt /etc/zero-matrix/proxy-ca.pem > /etc/zero-matrix/ca-bundle.pem && chmod -R a+r /etc/zero-matrix" +
        (net.caInSystemStore ? " && cp /etc/zero-matrix/proxy-ca.pem /usr/local/share/ca-certificates/matrix-proxy.crt && update-ca-certificates >/dev/null 2>&1" : "")]);
    }
    return name;
  };

  const phases = profile.imageUpdate ? ["first", "again"] : ["first"];
  for (const phase of phases) {
    const name = client(phase);
    say(`phase ${phase}: running the path (${cores} cores, ${result.machine.memoryMiB} MiB, ${net.mode}${net.tls === "intercept" ? ", TLS opened" : ""})`);
    // After an image update the computer lost what was installed on it: the reopen says what it put back.
    const repair = phase !== "first" && profile.imageUpdate && profile.user !== "nonroot" ? ["-e", "EXPECT_REPAIR=1"] : [];
    // Where an image update keeps only the home folder, the agent works there, as the platform's agent does.
    const work = profile.imageUpdate ? home : "/workspace";
    const path = spawnSync(podman, ["exec", "--user", user, "-w", work, "-e", `PHASE=${phase}`, ...repair,
      "-e", `CLI=${/^https?:/.test(cli) ? cli : "/cli/zero-cli.tgz"}`,
      ...(profile.tmpfs?.limitMiB ? ["-e", `TMPFS_LIMIT_MB=${profile.tmpfs.limitMiB}`] : []), name, "bash", "/usr/local/bin/zero-matrix-path"],
      { encoding: "utf8", timeout: PHASE_BUDGET_MS, maxBuffer: 16 << 20 });
    result.exec ??= {};
    result.exec[phase] = {
      status: path.status,
      signal: path.signal,
      error: path.error?.message,
      output: `${path.stdout ?? ""}${path.stderr ?? ""}`.trim().split("\n").slice(-20).join("\n"),
    };
    const copied = tryRun(["cp", `${name}:/report/.`, out]);
    if (copied.status !== 0) say(`could not copy the report: ${copied.stderr.trim()}`);
    const file = join(out, phase === "first" ? "steps.jsonl" : `steps-${phase}.jsonl`);
    const lines = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    const steps = lines.flatMap((line) => {
      try {
        return line ? [JSON.parse(line)] : [];
      } catch {
        return [];
      }
    });
    result.steps.push(...steps);
    const failed = steps.find((s) => !s.ok);
    if (failed || path.status !== 0) break;
    if (phase !== phases.at(-1)) {
      // An image update: the system's packages go, the home folder stays.
      say("image update: a fresh container from the image, the same home folder");
      tryRun(["rm", "-f", "-t", "0", name]);
    }
  }
  if (proxyName) {
    const hosts = tryRun(["exec", proxyName, "cat", "/state/hosts.json"]);
    try {
      result.hosts = JSON.parse(hosts.stdout);
    } catch {
      result.hosts = undefined;
      result.hostsError = `the proxy's host list could not be read (${hosts.stderr.trim() || "unreadable"})`;
    }
    writeFileSync(join(out, "proxy.log"), tryRun(["logs", proxyName]).stdout);
  }
}

function judge() {
  const failed = result.steps.find((s) => !s.ok);
  const order = (phase) =>
    (phase === "first" ? ["install", "new"] : ["reopen"].concat(profile.user !== "nonroot" ? ["repair"] : []))
      .concat(["run", "capture", "play", "capture-play", "input", "record", "status", "logs", "describe"])
      .concat(phase === "first" ? [] : ["second", "engine-list", "update"])
      .concat(["close"])
      .concat(profile.tmpfs?.limitMiB ? ["tmpfs-use"] : []);
  // A capture must show something: more than one colour, and no one colour over 99.9 % of it.
  for (const step of result.steps.filter((s) => s.ok && s.step.startsWith("capture"))) {
    const file = join(out, `${step.step === "capture" ? "shot1" : "shot2"}${step.phase === "first" ? "" : `-${step.phase}`}.png`);
    let picture;
    try {
      picture = existsSync(file) ? pngColours(readFileSync(file)) : { error: "missing" };
    } catch (error) {
      picture = { error: `unreadable (${error.message})` };
    }
    step.colours = picture.colours ?? picture.error;
    step.dominant = picture.dominant;
    if (picture.error || picture.colours < 2 || picture.dominant > 0.999) {
      // Every capture is measured; the first blank one is where the path failed.
      step.ok = false;
      step.tail = picture.error
        ? `the capture is ${picture.error}`
        : `the capture is ${picture.colours < 2 ? "a single colour" : `${(picture.dominant * 100).toFixed(2)} % one colour`} (${picture.width}x${picture.height})`;
    }
  }
  const first = result.steps.find((s) => !s.ok) ?? failed;
  // The first picture that shows something, whichever capture it came from.
  const firstPng = result.steps.find((s) => s.step.startsWith("capture") && s.phase === "first" && s.ok);
  result.secondsToFirstPng = firstPng?.at;
  const phases = profile.imageUpdate ? ["first", "again"] : ["first"];
  const missing = phases
    .flatMap((phase) => order(phase).map((step) => ({ phase, step })))
    .find(({ phase, step }) => !result.steps.some((s) => s.phase === phase && s.step === step));
  if (!first && missing) {
    // The path stopped without a step saying so: what the run itself printed is the reason.
    const ran = result.exec?.[missing.phase];
    result.failedStep = missing.phase === "first" ? missing.step : `${missing.step} (${missing.phase})`;
    result.reason = `the path ended before this step${ran ? ` (exit ${ran.status ?? ran.signal ?? "none"}${ran.error ? `: ${ran.error}` : ""})\n${ran.output}` : ""}`;
  } else if (first) {
    result.failedStep = first.phase === "first" ? first.step : `${first.step} (${first.phase})`;
    result.reason = first.timedOut ? `timed out after ${first.seconds} s\n${first.tail}` : first.tail;
  }
  const passed = !result.failedStep;
  const known = profile.knownFailure;
  if (!known) result.status = passed ? "pass" : "fail";
  // A failure that depends on the runner's speed may pass; that row is green then.
  else if (passed) result.status = known.mayPass ? "pass" : "known-passes";
  else
    result.status =
      result.failedStep === known.step && (!known.says || (result.reason ?? "").includes(known.says))
        ? "known"
        : "known-changed";
  if (result.hosts) {
    result.hostsAsked = result.hosts.length;
    result.hostsRefused = result.hosts.filter((h) => !h.allowed).map((h) => h.host);
  }
}

try {
  await main();
} catch (error) {
  result.reason = `the matrix could not run this profile: ${error.stderr?.toString().trim() || error.message}`;
  result.failedStep = "setup";
} finally {
  for (const name of made.containers.reverse()) tryRun(["rm", "-f", "-t", "0", name]);
  for (const name of made.networks) tryRun(["network", "rm", "-f", name]);
  for (const name of made.volumes) tryRun(["volume", "rm", "-f", name]);
}
try {
  if (result.failedStep !== "setup") judge();
  else result.status = "fail";
} catch (error) {
  result.status = "fail";
  result.failedStep ??= "judge";
  result.reason = `the matrix could not judge this run: ${error.message}`;
}
writeFileSync(join(out, "result.json"), JSON.stringify(result, null, 2));
say(`${result.status}${result.failedStep ? ` at ${result.failedStep}` : ""}${result.secondsToFirstPng ? `; first picture at ${result.secondsToFirstPng} s` : ""}`);
