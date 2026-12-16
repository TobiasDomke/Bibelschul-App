// The app, device sync, reading groups and reminders run on the home server
// (server/index.ts). No credentials belong in frontend configuration.
export const HOME = "https://zenserver.tail41c8c5.ts.net";
export const SERVICE_API = import.meta.env?.VITE_SERVICE_API ?? HOME;
/** The app's former address. It stays usable until its readers have moved. */
export const atFormerAddress = () =>
  globalThis.location?.hostname.endsWith("leseweg.pages.dev") ?? false;

/** Error codes of the service, plus "offline" when it cannot be reached. */
export class ServiceError extends Error {
  constructor(
    readonly code: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

/** 32 random bytes: the secret of this installation. The server keeps a hash. */
export function newToken() {
  return btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

export type Call = (
  method: string,
  path: string,
  token: string,
  body?: unknown,
) => Promise<Record<string, any>>;

export const serviceCall: Call = async (method, path, token, body) => {
  let response: Response;
  try {
    response = await fetch(SERVICE_API + path, {
      method,
      cache: "no-store",
      headers: {
        Authorization: "Bearer " + token,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new ServiceError("offline");
  }
  let data: Record<string, any>;
  try {
    data = await response.json();
  } catch {
    throw new ServiceError("unavailable");
  }
  if (!response.ok)
    throw new ServiceError(
      typeof data.error === "string" ? data.error : "unavailable",
      data,
    );
  return data;
};

const CODE = "[ABCDEFGHJKMNPQRSTUVWXYZ23456789]";
/** Pulls an eight-character code out of typed text, a message or a link. */
export function parseCode(raw: string) {
  const upper = raw.toUpperCase();
  // No lookbehind: iOS before 16.4 does not know it.
  const dashed = new RegExp(
    `(?:^|[^A-Z0-9-])(${CODE}{4})-(${CODE}{4})(?![A-Z0-9-])`,
  ).exec(upper);
  if (dashed) return `${dashed[1]}-${dashed[2]}`;
  const compact = upper.replace(/[\s-]/g, "");
  return new RegExp(`^${CODE}{8}$`).test(compact)
    ? `${compact.slice(0, 4)}-${compact.slice(4)}`
    : null;
}
/** A recovery code: 24 characters, grouped by four. */
export function parseRecoveryCode(raw: string) {
  const compact = raw.toUpperCase().replace(/[\s-]/g, "");
  return new RegExp(`^${CODE}{24}$`).test(compact)
    ? compact.match(/.{4}/g)!.join("-")
    : null;
}
