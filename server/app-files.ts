// Serves the built web app (dist/) like the static hosting did: every file is
// read once at start, so a request can only ever name a known file. Headers
// come from dist/_headers, the same file Cloudflare Pages uses.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};
const compressible = /text|javascript|json|svg/;

type Rule = { pattern: RegExp; headers: [string, string][] };
export function parseHeaderRules(text: string) {
  const rules: Rule[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) {
      const at = line.indexOf(":");
      rules.at(-1)?.headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
    } else {
      const escaped = line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      rules.push({ pattern: new RegExp(`^${escaped}$`), headers: [] });
    }
  }
  return rules;
}

type AppFile = { etag: string; headers: Headers; plain: Buffer; br?: Buffer; gzip?: Buffer };

export function loadApp(root: string) {
  const list = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? list(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : [],
    );
  const rules = parseHeaderRules(readFileSync(join(root, "_headers"), "utf8"));
  const files = new Map<string, AppFile>();
  for (const path of list(root)) {
    const name = "/" + relative(root, path).split("\\").join("/");
    if (name === "/_headers") continue;
    const type = types[extname(name)];
    if (!type) continue;
    const plain = readFileSync(path);
    const headers = new Headers({ "Content-Type": type, "Cache-Control": "no-cache" });
    for (const rule of rules)
      if (rule.pattern.test(name)) for (const [key, value] of rule.headers) headers.set(key, value);
    const small = compressible.test(type) && plain.length > 1024;
    files.set(name === "/index.html" ? "/" : name, {
      etag: `"${createHash("sha256").update(plain).digest("hex").slice(0, 32)}"`,
      headers,
      plain,
      ...(small ? { br: brotliCompressSync(plain), gzip: gzipSync(plain) } : {}),
    });
  }
  if (!files.has("/")) throw new Error("index.html is missing");

  /** null: not a file of the app. */
  return (method: string, path: string, accept = "", known = ""): Response | null => {
    // Unknown pages open the app, unknown files do not exist.
    const file = files.get(path) ?? (path === "/index.html" || !extname(path) ? files.get("/") : undefined);
    if (!file || (method !== "GET" && method !== "HEAD")) return null;
    const headers = new Headers(file.headers);
    headers.set("ETag", file.etag);
    if (file.br) headers.set("Vary", "Accept-Encoding");
    if (known.split(",").some((tag) => tag.trim().replace(/^W\//, "") === file.etag))
      return new Response(null, { status: 304, headers });
    const encoding = file.br && /\bbr\b/.test(accept) ? "br" : file.gzip && /\bgzip\b/.test(accept) ? "gzip" : null;
    const body = encoding ? file[encoding]! : file.plain;
    if (encoding) headers.set("Content-Encoding", encoding);
    headers.set("Content-Length", String(body.length));
    return new Response(method === "HEAD" ? null : new Uint8Array(body), { headers });
  };
}
export type AppFiles = ReturnType<typeof loadApp>;
