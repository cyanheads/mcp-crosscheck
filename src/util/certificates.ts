/**
 * @file src/util/certificates.ts
 * The caller's certificate settings, in the form a child process needs them.
 * Ground truth reads them in this process, from the caller's directory, while
 * every client runs from the run's scratch directory, where a relative path
 * names nothing. Each path is therefore made absolute before a child gets it.
 */
import { delimiter, isAbsolute, resolve } from 'node:path';

/** `path` from this process's directory. An empty value stays empty: it names no file. */
function absolutePath(path: string): string {
  return path === '' || isAbsolute(path) ? path : resolve(path);
}

/**
 * Which certificate authorities a program trusts, each with how a child is
 * given it. The `NODE_` ones are read by Node, the others by OpenSSL and by
 * clients written in Rust and Go; `SSL_CERT_DIR` can list several directories.
 */
const TRUST_VARIABLES: Record<string, (value: string) => string> = {
  NODE_EXTRA_CA_CERTS: absolutePath,
  NODE_USE_SYSTEM_CA: (value) => value,
  SSL_CERT_DIR: (value) => value.split(delimiter).map(absolutePath).join(delimiter),
  SSL_CERT_FILE: absolutePath,
};

/** The certificate settings `caller` has, and no other variable, with every path absolute. */
export function certificateSettings(caller: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(TRUST_VARIABLES).flatMap(([name, forChild]) => {
      const value = caller[name];
      return value === undefined ? [] : [[name, forChild(value)]];
    }),
  );
}
