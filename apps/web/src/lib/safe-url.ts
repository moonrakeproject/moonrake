export interface ExternalLink {
  href: string;
  host: string;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Validate an untrusted external URL and return a normalized http/https href, or null. */
function parse(raw: string | null | undefined): string | null {
  if (!raw || hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\/[^/\\]/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Validate an untrusted external URL and return its safe href and display host/path. */
function format(raw: string | null | undefined): ExternalLink | null {
  const href = parse(raw);
  if (!href || !raw) return null;
  const host = raw.trim().replace(/^https?:\/\//i, "");
  if (!host) return null;
  return { href, host };
}

export const externalUrl = { parse, format };
