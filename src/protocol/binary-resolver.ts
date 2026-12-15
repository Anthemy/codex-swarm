import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function isExistingFile(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

export interface ResolveCodexBinaryOptions {
  platform?: NodeJS.Platform;
  arch?: string;
}

/**
 * Deterministically resolves the native `codex` / `codex.exe` binary path,
 * bypassing Windows `.cmd` / `.ps1` wrappers that corrupt argument quoting
 * or leave orphan console processes.
 */
export function resolveCodexBinary(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveCodexBinaryOptions
): string {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;

  // 1. Explicit CODEX_SWARM_CODEX_BIN override
  const explicitOverride = env.CODEX_SWARM_CODEX_BIN?.trim();
  if (explicitOverride && isExistingFile(explicitOverride)) {
    return path.resolve(explicitOverride);
  }

  const homeDir = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();

  // 2. Windows npm global native vendor binary
  if (platform === "win32") {
    const appData =
      env.APPDATA !== undefined
        ? env.APPDATA.trim()
        : path.join(homeDir, "AppData", "Roaming");

    if (appData) {
      const archPkg = arch === "arm64" ? "arm64" : "x64";
      const targetTriple =
        arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";

      const nestedNpmExe = path.join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        `codex-win32-${archPkg}`,
        "vendor",
        targetTriple,
        "bin",
        "codex.exe"
      );
      if (isExistingFile(nestedNpmExe)) {
        return path.resolve(nestedNpmExe);
      }

      const hoistedNpmExe = path.join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        `codex-win32-${archPkg}`,
        "vendor",
        targetTriple,
        "bin",
        "codex.exe"
      );
      if (isExistingFile(hoistedNpmExe)) {
        return path.resolve(hoistedNpmExe);
      }
    }
  }

  // 3. CODEX_CLI_PATH injected by Codex Desktop App
  const codexCliPath = env.CODEX_CLI_PATH?.trim();
  if (codexCliPath && isExistingFile(codexCliPath)) {
    return path.resolve(codexCliPath);
  }

  // 4. Windows Codex Desktop App local builds (%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe)
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA !== undefined
        ? env.LOCALAPPDATA.trim()
        : path.join(homeDir, "AppData", "Local");

    if (localAppData) {
      const desktopBinRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
      try {
        if (fs.existsSync(desktopBinRoot) && fs.statSync(desktopBinRoot).isDirectory()) {
          const candidates = fs
            .readdirSync(desktopBinRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => path.join(desktopBinRoot, entry.name, "codex.exe"))
            .filter((exePath) => isExistingFile(exePath))
            .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

          if (candidates.length > 0) {
            return path.resolve(candidates[0]!);
          }
        }
      } catch {
        // Ignore unreadable desktop bin directories and fall through
      }
    }
  } else {
    // 5. POSIX PATH symlink resolution to real binary / Node entrypoint
    const pathEntries = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
    for (const dir of pathEntries) {
      const candidate = path.join(dir, "codex");
      if (isExistingFile(candidate)) {
        try {
          return fs.realpathSync(candidate);
        } catch {
          return path.resolve(candidate);
        }
      }
    }
  }

  return "codex";
}
