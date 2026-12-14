import pkg from "../../../package.json" with { type: "json" };

export function resolveDisplayVersion(
  buildVersion: string | undefined,
  packageVersion: string
): string {
  const value = typeof buildVersion === "string" ? buildVersion.trim().replace(/^v/i, "") : "";
  return value || packageVersion;
}

export const APP_CONFIG = {
  name: "OmniRoute",
  description: "AI Gateway for Multi-Provider LLMs",
  version: pkg.version,
  // AZOX: display-only build version (e.g. "3.8.54-azox.3"), inlined at build time
  // from the OMNIROUTE_DISPLAY_VERSION build arg. `version` stays the upstream
  // package.json value for update checks, outbound headers and MCP/A2A metadata.
  displayVersion: resolveDisplayVersion(
    process.env.NEXT_PUBLIC_OMNIROUTE_DISPLAY_VERSION,
    pkg.version
  ),
};

export const THEME_CONFIG = {
  storageKey: "theme",
  defaultTheme: "system",
};
