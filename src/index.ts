#!/usr/bin/env node
// `zero` and `zeromind` connect shell callers and agent harnesses to hosted
// ZeroMind, and open worlds and transfer files from this machine.
const argv = process.argv.slice(2);
const command = argv[0];
const run = async (): Promise<void> => {
  // Every request goes through the proxy and trusts the authorities the
  // environment names.
  const { useEnvironmentNetwork } = await import("./network.js");
  useEnvironmentNetwork();
  if (command === "--version" || command === "-v") {
    const { versionText } = await import("./cli-release.js");
    process.stdout.write(await versionText());
    return;
  }
  const { releaseNotice } = await import("./cli-release.js");
  const notice = releaseNotice(command);
  if (notice) process.stderr.write(notice + "\n");
  // The skill is text in the package: printing it touches no data folder.
  // `zero agent <tool>` is the engine's toolbox of that name.
  if (command === "agent" && (argv.length === 1 || argv[1].startsWith("-"))) {
    const { runAgentCli } = await import("./agent-skill.js");
    runAgentCli(argv.slice(1), (text) => process.stdout.write(text));
    return;
  }
  // A home folder held in memory keeps neither the engine nor the games: they go to a disk.
  const { useDurableDataRoot } = await import("./durable-dirs.js");
  const { cacheDir, defaultDataDir } = await import("./config.js");
  useDurableDataRoot(defaultDataDir(), cacheDir(), (line) => process.stderr.write(line + "\n"));
  if (command === "engine") {
    const { runEngineCli } = await import("./engine-install.js");
    await runEngineCli(argv.slice(1));
    return;
  }
  if (command === "update") {
    const { runUpdateCli } = await import("./engine-install.js");
    await runUpdateCli(argv.slice(1));
    return;
  }
  if (command === "upgrade") {
    const { runUpgradeCli } = await import("./cli-release.js");
    await runUpgradeCli(argv.slice(1));
    return;
  }
  if (command === "doctor") {
    const { runDoctorCli } = await import("./cli-doctor.js");
    await runDoctorCli(argv.slice(1));
    return;
  }
  if (command === "bash-env") {
    const { runBashEnvCli } = await import("./bash-env.js");
    runBashEnvCli(argv.slice(1));
    return;
  }
  if (
    !command ||
    [
      "--help",
      "-h",
      "--context",
      "--engine",
      "login",
      "whoami",
      "logout",
      "sessions",
      "connect",
      "disconnect",
      "tools",
      "call",
      "bash",
      "open",
      "engines",
      "close",
      "new",
      "run",
      "capture",
      "publish",
      "export",
      "guide",
      "play",
      "edit",
      "input",
      "record",
      "logs",
      "status",
      "mcp",
    ].includes(command)
  ) {
    const { runRemoteCli } = await import("./cli-remote.js");
    await runRemoteCli(argv);
    return;
  }
  if (command === "install") {
    const { runInstallCli } = await import("./cli-install.js");
    await runInstallCli(argv.slice(1));
    return;
  }
  if (command === "upload") {
    const { runUploadCli } = await import("./cli-upload.js");
    await runUploadCli(argv.slice(1));
    return;
  }
  if (command === "preview") {
    const { runPreviewCli } = await import("./cli-preview.js");
    await runPreviewCli(argv.slice(1));
    return;
  }
  if (["link", "unlink"].includes(command)) {
    const { runLinkCli } = await import("./cli-link.js");
    await runLinkCli(argv);
    return;
  }
  // Every other word is the engine's: a search, or a toolbox and its tool.
  const { runRemoteCli } = await import("./cli-remote.js");
  await runRemoteCli(argv);
};
// A failure is reported and the exit code set, never `process.exit()`: on
// Windows, exiting the process while a socket is still closing aborts it with
// a libuv assertion instead of the message and the code the caller expects.
run().catch((e) => {
  process.stderr.write(`zeromind: ${(e as Error).message}\n`);
  process.exitCode = 1;
});
