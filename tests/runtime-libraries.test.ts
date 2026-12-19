import { expect, it } from "vitest";
import { describeRendererCheckFailure } from "../src/engine-launch.js";
import { RUNTIME_LIBRARY_PACKAGES, linuxFamily } from "../src/runtime-libraries.js";

// What the dynamic loader printed on a clean Debian 13 container (zeromind-plugin#86).
const LOADER =
  "native: error while loading shared libraries: libdbus-1.so.3: cannot open shared object file: No such file or directory";
const DEBIAN = 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\nVERSION_ID="13"\n';
const UBUNTU = 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n';
const FEDORA = 'NAME="Fedora Linux"\nID=fedora\n';
const NIXOS = "NAME=NixOS\nID=nixos\n";

it("names a missing shared library and the package that provides it, not an engine update", () => {
  const message = describeRendererCheckFailure(LOADER, DEBIAN);
  expect(message).toContain("this system has no libdbus-1.so.3");
  expect(message).toContain(
    "the package libdbus-1-3 provides it: sudo apt-get install libdbus-1-3",
  );
  expect(message).toContain("zero engine install --software-rendering");
  expect(message).not.toContain("Update the engine");
  expect(message).not.toContain("software graphics driver");
  expect(describeRendererCheckFailure(LOADER, UBUNTU)).toContain("On Debian and Ubuntu");
  expect(describeRendererCheckFailure(LOADER, FEDORA)).toContain("sudo dnf install dbus-libs");
  expect(describeRendererCheckFailure(LOADER, NIXOS)).toContain("pkgs.dbus");
});

it("names the package for each family on a distribution it cannot place", () => {
  const message = describeRendererCheckFailure(
    "native: error while loading shared libraries: libasound.so.2: cannot open shared object file",
    "ID=gentoo\n",
  );
  expect(message).toContain("this system has no libasound.so.2");
  expect(message).toContain("Debian and Ubuntu: libasound2t64");
  expect(message).toContain("Fedora and RHEL: alsa-lib");
});

it("knows a package for every library the engine loads, in every family", () => {
  for (const [library, packages] of Object.entries(RUNTIME_LIBRARY_PACKAGES))
    for (const family of ["debian", "fedora", "arch", "suse", "nixos"] as const)
      expect(packages[family], `${library} on ${family}`).toBeTruthy();
  expect(linuxFamily('ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n')).toBe("suse");
  expect(linuxFamily('ID=rocky\nID_LIKE="rhel centos fedora"\n')).toBe("fedora");
  expect(linuxFamily("ID=alpine\n")).toBeUndefined();
});

it("keeps the renderer remedy for a failure that is not the loader's", () => {
  expect(describeRendererCheckFailure("adapter refused", DEBIAN)).toContain(
    "CPU rendering requires a software graphics driver",
  );
});

it("names the package of the release: libasound2 before the 64-bit time move, libasound2t64 after (#97)", () => {
  const LOADER = "native: error while loading shared libraries: libasound.so.2: cannot open shared object file";
  expect(describeRendererCheckFailure(LOADER, 'ID=ubuntu\nVERSION_ID="22.04"\n')).toContain(
    "sudo apt-get install libasound2\n",
  );
  expect(describeRendererCheckFailure(LOADER, 'ID=debian\nVERSION_ID="13"\n')).toContain(
    "sudo apt-get install libasound2t64",
  );
});
