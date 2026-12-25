/**
 * @file src/adapters/capture-environment.ts
 * The environment every capture-only client starts with, in place of the
 * caller's: a throwaway `HOME` and temp directory, the caller's `PATH`, the
 * target's header values, the caller's certificate settings for an HTTPS
 * target, and the fence that keeps the client on loopback.
 *
 * The fence names the model intercept as the client's proxy for every scheme.
 * Clients open connections of their own at startup (Codex to `github.com` and
 * `chatgpt.com`, Claude Code to `api.anthropic.com`), and each then reaches the
 * intercept, which refuses it (src/adapters/model-intercept.ts). `NO_PROXY`
 * exempts loopback and the HTTP target's own host, so those stay direct. A stdio
 * target never sees any of it: its launcher (src/launch-target.ts) starts it
 * with ground truth's environment.
 */
import type { AdapterTarget } from '../types.js';

const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];
/**
 * Which certificate authorities a program trusts: the first two are read by
 * Node, the others by OpenSSL and by clients written in Rust and Go.
 */
const TRUST_VARIABLES = [
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_SYSTEM_CA',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
];

/** One HTTP target header as a client configuration refers to it: its value is in `variable`, and only there. */
export interface TargetHeader {
  name: string;
  /** The environment variable holding the header's value. */
  variable: string;
}

/**
 * The target's headers, each with the environment variable that carries its
 * value, for a client to expand from its configuration. None for a stdio target.
 */
export function targetHeaders(target: AdapterTarget): TargetHeader[] {
  if (target.kind !== 'http') return [];
  return Object.keys(target.headers ?? {}).map((name, index) => ({
    name,
    variable: `MCP_CROSSCHECK_TARGET_HEADER_${index}`,
  }));
}

/** Holds an HTTP target's URL, for a configuration that refers to it instead of writing it out. */
export const TARGET_URL_VARIABLE = 'MCP_CROSSCHECK_TARGET_URL';
/** Holds a lone `$`, for a configured value to carry one that starts no variable. */
export const DOLLAR_VARIABLE = 'MCP_CROSSCHECK_DOLLAR';

/** `${NAME}`, the reference several clients replace with an environment variable's value. */
export function envReference(variable: string): string {
  return `\${${variable}}`;
}

/** The target's headers as a configuration that expands `${NAME}` spells them: each name with its reference. */
export function referencedHeaders(headers: readonly TargetHeader[]): Record<string, string> {
  return Object.fromEntries(headers.map(({ name, variable }) => [name, envReference(variable)]));
}

/** `dir` as the temp directory. Windows programs look it up as `TEMP` or `TMP`, the rest as `TMPDIR`. */
export function tempDirectory(dir: string): Record<string, string> {
  return { TEMP: dir, TMP: dir, TMPDIR: dir };
}

/**
 * The hosts a fenced client reaches directly. A target's IPv6 literal is listed
 * without its URL brackets, as Go and Rust clients look it up, and with them, as
 * undici does: it reads the end of a bare `::1` as a port.
 */
function directHosts(target: AdapterTarget): string {
  const hosts = new Set(LOOPBACK_HOSTS);
  if (target.kind === 'http') {
    const { hostname } = new URL(target.url);
    hosts.add(hostname.replace(/^\[|\]$/g, '')).add(hostname);
  }
  return [...hosts].join(',');
}

/**
 * The caller's certificate settings, for an HTTPS target. Ground truth connects
 * under them, so without them a client refuses a server signed by a private
 * authority that ground truth has just reached.
 */
function trustSettings(target: AdapterTarget, caller: NodeJS.ProcessEnv): Record<string, string> {
  if (target.kind !== 'http' || new URL(target.url).protocol !== 'https:') return {};
  return Object.fromEntries(
    TRUST_VARIABLES.flatMap((name) => {
      const value = caller[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/**
 * Build a capture-only client's whole base environment; it inherits nothing
 * beside this. On Windows, starting a process fills in `USERPROFILE` and `TEMP`
 * from the caller when they are absent, and a client would then use the
 * caller's own profile, so both are always named.
 */
export function captureEnvironment(options: {
  /** The caller's own environment, read for its certificate settings alone. */
  caller: NodeJS.ProcessEnv;
  home: string;
  /** The model intercept's origin, `http://127.0.0.1:<port>`. */
  origin: string;
  path: string;
  target: AdapterTarget;
  tmpDir: string;
}): Record<string, string> {
  const { caller, home, origin, path, target, tmpDir } = options;
  const environment: Record<string, string> = {
    HOME: home,
    PATH: path,
    USERPROFILE: home,
    ...tempDirectory(tmpDir),
    ...trustSettings(target, caller),
  };
  const values = target.kind === 'http' ? (target.headers ?? {}) : {};
  for (const { name, variable } of targetHeaders(target)) {
    environment[variable] = values[name] as string;
  }
  const fence = [
    ...PROXY_VARIABLES.map((name) => [name, origin] as const),
    ['NO_PROXY', directHosts(target)] as const,
  ];
  // Clients disagree on case: curl, for one, ignores `HTTP_PROXY`.
  for (const [name, value] of fence) {
    environment[name] = value;
    environment[name.toLowerCase()] = value;
  }
  return environment;
}
