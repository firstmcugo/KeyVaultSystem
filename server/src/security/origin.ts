function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function parseConfiguredOrigins(rawOrigins: string): Set<string> {
  const allowed = new Set<string>();
  for (const part of rawOrigins.split(',')) {
    const normalized = normalizeOrigin(part);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

export function isAllowedCorsOrigin(input: {
  origin: string | undefined;
  configuredOrigins: string;
  nodeEnv: string;
  requestProtocol?: string;
  requestHost?: string;
}): boolean {
  if (!input.origin) {
    return true;
  }

  const normalizedOrigin = normalizeOrigin(input.origin);
  if (!normalizedOrigin) {
    return false;
  }

  // 1. Explicitly configured CLIENT_ORIGIN (supports comma-separated list & strips trailing slashes)
  const allowedSet = parseConfiguredOrigins(input.configuredOrigins);
  if (allowedSet.has(normalizedOrigin)) {
    return true;
  }

  // 2. Same-origin requests served behind Nginx / reverse proxy
  if (input.requestHost) {
    const cleanHost = input.requestHost.trim().toLowerCase();
    const proto = (input.requestProtocol || 'http').replace(/:$/, '').toLowerCase();
    const sameProtoOrigin = normalizeOrigin(`${proto}://${cleanHost}`);
    if (sameProtoOrigin && normalizedOrigin === sameProtoOrigin) {
      return true;
    }
    // Permit HTTPS frontend -> HTTP backend when reverse proxy terminates TLS without X-Forwarded-Proto
    if (proto === 'http') {
      const httpsSameHostOrigin = normalizeOrigin(`https://${cleanHost}`);
      if (httpsSameHostOrigin && normalizedOrigin === httpsSameHostOrigin) {
        return true;
      }
    }
  }

  // 3. Local development loopback origins
  if (
    input.nodeEnv !== 'production' &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalizedOrigin)
  ) {
    return true;
  }

  return false;
}
