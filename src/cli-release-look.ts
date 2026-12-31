// The daily look for a newer CLI, in a process of its own (see `releaseNotice`).
// With no answer it leaves what is known as it is.
import { look } from "./cli-release.js";
import { useEnvironmentNetwork } from "./network.js";

useEnvironmentNetwork();
look().catch(() => {});
