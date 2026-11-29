const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { prunePlatformBinaries } = require("./packaging/platform-binaries.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- electron-builder 以 CommonJS 加载本钩子，取同目录的 CommonJS 模块只有 require（上面三行的存量冻结在 eslint-suppressions.json）
const { writeInstallerManifest } = require("./packaging/installer-manifest.cjs");

const DEFAULT_LOCAL_SIGN_IDENTITY = "Nomi Local Codesign";
const IDENTITY_LINE_RE = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?\s*$/;

function parseCodesigningIdentities(output) {
  const identities = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = IDENTITY_LINE_RE.exec(line);
    if (!match) continue;
    const [, hash, name, status] = match;
    if (status && /CSSMERR_|REVOKED|EXPIRED/i.test(status)) continue;
    identities.push({ hash, name });
  }
  return identities;
}

function isTruthyCiFlag(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

function resolveMacSignIdentity({
  env = process.env,
  runCommand = execFileSync,
} = {}) {
  const explicit = String(env.NOMI_MAC_SIGN_IDENTITY || "").trim();
  if (explicit) {
    if (explicit === "-") {
      return { identity: "-", source: "env-ad-hoc", label: "-" };
    }
    return { identity: explicit, source: "env", label: explicit };
  }

  if (!isTruthyCiFlag(env.CI)) {
    try {
      const output = runCommand(
        "/usr/bin/security",
        ["find-identity", "-v", "-p", "codesigning"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const localCert = parseCodesigningIdentities(output).find(
        (item) => item.name === DEFAULT_LOCAL_SIGN_IDENTITY,
      );
      if (localCert) {
        return {
          identity: localCert.hash,
          source: "local-cert",
          label: `${localCert.name} (${localCert.hash.slice(0, 8)})`,
        };
      }
    } catch {
      // 钥匙串不可访问（如受限沙箱）时安静回退到 ad-hoc 签名，避免阻断构建。
    }
  }

  return { identity: "-", source: "ad-hoc", label: "-" };
}

function signMacApp(appPath, options = {}) {
  const runCommand = options.runCommand || execFileSync;
  const resolved = resolveMacSignIdentity({ env: options.env, runCommand });
  console.log(`[afterPack] macOS codesign: ${resolved.label} (${resolved.source})`);
  runCommand("/usr/bin/codesign", [
    "--force",
    "--deep",
    "--sign",
    resolved.identity,
    "--timestamp=none",
    appPath,
  ], { stdio: "inherit" });
  return resolved;
}

exports.DEFAULT_LOCAL_SIGN_IDENTITY = DEFAULT_LOCAL_SIGN_IDENTITY;
exports.parseCodesigningIdentities = parseCodesigningIdentities;
exports.resolveMacSignIdentity = resolveMacSignIdentity;
exports.signMacApp = signMacApp;

exports.default = async function afterPack(context) {
  const resourcesPath = context.electronPlatformName === "darwin"
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
  const unpackedNodeModulesPath = path.join(resourcesPath, "app.asar.unpacked", "node_modules");
  const pruned = prunePlatformBinaries(unpackedNodeModulesPath, context.electronPlatformName, context.arch);
  console.log(`[afterPack] target ${pruned.target}; removed ${pruned.removed.length} foreign-platform packages/binaries${pruned.removed.length ? `: ${pruned.removed.join(", ")}` : ""}`);

  if (context.electronPlatformName === "win32") {
    // 安装器清单必须在剪完平台二进制之后算：build/installer.nsh 卸载时只删清单里的条目（见 installer-manifest.cjs 头注释）。
    const written = writeInstallerManifest({
      appOutDir: context.appOutDir,
      projectDir: context.packager.projectDir,
      productFilename: context.packager.appInfo.productFilename,
      version: context.packager.appInfo.version,
      arch: context.arch,
      nsisOptions: context.packager.config.nsis || {},
      fileAssociations: context.packager.fileAssociations,
    });
    console.log(`[afterPack] installer manifest: ${written.manifest.files.length} files, ${written.manifest.dirs.length} dirs -> ${path.relative(context.packager.projectDir, written.nsh)}`);
    return;
  }

  if (context.electronPlatformName !== "darwin") return;

  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  signMacApp(appPath);
};
