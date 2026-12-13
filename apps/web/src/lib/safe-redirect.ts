const SAFE_REDIRECT_BASE = "http://moonrake.local";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** A path on this site to return to after login, else "/". */
export function safeRedirect(target: string | null): string {
  if (
    !target?.startsWith("/") ||
    target.startsWith("//") ||
    target.startsWith("/\\") ||
    hasControlChar(target)
  ) {
    return "/";
  }
  try {
    const parsed = new URL(target, SAFE_REDIRECT_BASE);
    if (
      parsed.origin !== SAFE_REDIRECT_BASE ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//") ||
      parsed.pathname.startsWith("/\\")
    ) {
      return "/";
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}
