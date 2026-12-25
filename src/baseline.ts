/**
 * @file src/baseline.ts
 * Strict version-1 baseline validation, finding reconciliation, and atomic persistence.
 */
import { randomUUID } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isAdapterName } from './adapters/index.js';
import { REDACTED } from './redact.js';
import { CONSTRAINT_KEYWORDS, isRecord } from './schema.js';
import type {
  AdapterName,
  BaselineableRuleId,
  BaselineDiagnostic,
  BaselineDocument,
  BaselineEntry,
  BaselineEvidence,
  Finding,
  FindingEvidence,
  GroundTruthRuleId,
  RuntimeRuleId,
  ToolRenameChange,
} from './types.js';
import { canonicalize, canonicalJson } from './util/canonical-json.js';

/** Keyed by the union, so a new change does not compile until it is listed here. */
const TOOL_RENAME_CHANGES: Record<ToolRenameChange, true> = {
  hashed: true,
  sanitized: true,
  shortened: true,
};

/**
 * Rules describing a failed run rather than a rendered surface — never
 * baselineable, and a run that reports one never rewrites a baseline. Keyed by
 * `RuntimeRuleId`, so a new runtime rule does not typecheck until it is listed here.
 */
export const RUNTIME_RULES: ReadonlySet<string> = new Set(
  Object.keys({
    'adapter-broken': true,
    'canary-failed': true,
    'capture-failure': true,
    'handshake-failure': true,
  } satisfies Record<RuntimeRuleId, true>),
);
/**
 * Rules describing the advertised surface itself, reported under
 * `groundTruth.findings` — never baselineable. Keyed by `GroundTruthRuleId`,
 * so a new ground-truth rule does not typecheck until it is listed here.
 */
const GROUND_TRUTH_RULES: ReadonlySet<string> = new Set(
  Object.keys({
    'sdk-v1-rejected': true,
    'unsupported-dialect': true,
  } satisfies Record<GroundTruthRuleId, true>),
);

/**
 * Whether a baseline can hold this evidence. Runtime and ground-truth evidence
 * kinds equal their rule ids, so the two exhaustive sets above are exactly the
 * kinds `BaselineEvidence` excludes.
 */
function isBaselineEvidence(evidence: FindingEvidence): evidence is BaselineEvidence {
  return !RUNTIME_RULES.has(evidence.kind) && !GROUND_TRUTH_RULES.has(evidence.kind);
}

const RULE_FOR_KIND: Record<BaselineEvidence['kind'], BaselineableRuleId> = {
  'anyof-ignored': 'anyof-ignored',
  'constraint-altered': 'constraint-altered',
  'constraint-dropped': 'constraint-dropped',
  'description-altered': 'description-altered',
  'description-lost': 'description-lost',
  'input-empty': 'empty-request-body',
  'output-field-missing': 'output-schema-divergence',
  'output-field-retyped': 'output-schema-divergence',
  'output-field-untyped': 'output-schema-divergence',
  'output-nested-empty': 'output-schema-divergence',
  'output-root-empty': 'output-schema-divergence',
  'property-excluded': 'property-excluded',
  'property-missing': 'property-missing',
  'property-retyped': 'property-retyped',
  'property-untyped': 'property-untyped',
  'required-dropped': 'required-dropped',
  'tool-missing': 'tool-missing',
  'tool-renamed': 'tool-renamed',
};

/** An actionable baseline document error; callers expose it as a usage error. */
export class BaselineValidationError extends Error {}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

const CONSTRAINT_KEYWORD_SET: ReadonlySet<string> = new Set(CONSTRAINT_KEYWORDS);

/**
 * A set as the engine emits it: non-empty and strictly ascending, so sorted and
 * free of repeats. Members are whatever strings the server wrote, the empty
 * string included; `isMember` narrows them to a closed vocabulary.
 */
function isCanonicalSet(
  value: unknown,
  isMember: (member: string) => boolean = () => true,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry, index) =>
        typeof entry === 'string' &&
        isMember(entry) &&
        (index === 0 || (value[index - 1] as string) < entry),
    )
  );
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

/**
 * `null` is accepted for untyped ground truth: the engine no longer reports it,
 * but entries an earlier version wrote still parse and reconcile as stale.
 */
function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/**
 * 0.1.0 redacted header values inside evidence as well as prose, so a baseline
 * it wrote can carry the marker in a constraint keyword, or in both types of a
 * retyping it reduced to `from === to`. Such an entry still parses and
 * reconciles as stale instead of failing the whole file.
 */
function isLegacyRedacted(value: string): boolean {
  return value.includes(REDACTED);
}

/**
 * Validate one evidence object against exactly the values the engine can emit,
 * so an entry that could never match a finding is rejected rather than left
 * stale. Server-authored strings (a type, a required name) may be empty.
 * Entries an earlier version wrote are the exception: untyped ground truth and
 * header-redacted keywords and types parse, and reconcile as stale.
 */
function parseEvidence(value: unknown): BaselineEvidence {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    throw new BaselineValidationError('baseline evidence must be an object with a known kind');
  }
  switch (value.kind) {
    case 'tool-missing':
    case 'anyof-ignored':
    case 'output-field-missing':
    case 'property-excluded':
      if (hasExactKeys(value, ['kind'])) return value as BaselineEvidence;
      break;
    case 'input-empty':
      if (
        hasExactKeys(value, ['branchOnly', 'expectedPropertyCount', 'kind', 'scope']) &&
        typeof value.branchOnly === 'boolean' &&
        positiveInteger(value.expectedPropertyCount) &&
        (value.scope === 'root' || value.scope === 'nested')
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'property-missing':
      if (
        hasExactKeys(value, ['declaredIn', 'kind']) &&
        (value.declaredIn === 'root' || value.declaredIn === 'branch')
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'property-untyped':
    case 'output-field-untyped':
      if (
        hasExactKeys(value, ['groundTruthType', 'kind']) &&
        nullableString(value.groundTruthType)
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'property-retyped':
    case 'output-field-retyped':
      if (
        hasExactKeys(value, ['from', 'kind', 'to']) &&
        typeof value.from === 'string' &&
        typeof value.to === 'string' &&
        (value.from !== value.to || isLegacyRedacted(value.from))
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'description-lost':
      if (
        hasExactKeys(value, ['kind', 'subject']) &&
        (value.subject === 'tool' || value.subject === 'property')
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'tool-renamed':
      if (
        hasExactKeys(value, ['change', 'kind']) &&
        typeof value.change === 'string' &&
        Object.hasOwn(TOOL_RENAME_CHANGES, value.change)
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'description-altered':
      if (
        hasExactKeys(value, ['change', 'kind', 'subject']) &&
        (value.change === 'rewritten' || value.change === 'truncated') &&
        (value.subject === 'tool' || value.subject === 'property')
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'constraint-altered':
    case 'constraint-dropped':
      if (
        hasExactKeys(value, ['keywords', 'kind']) &&
        isCanonicalSet(
          value.keywords,
          (keyword) => CONSTRAINT_KEYWORD_SET.has(keyword) || isLegacyRedacted(keyword),
        )
      ) {
        return value as BaselineEvidence;
      }
      break;
    case 'required-dropped':
      if (hasExactKeys(value, ['kind', 'names']) && isCanonicalSet(value.names)) {
        return value as BaselineEvidence;
      }
      break;
    case 'output-root-empty':
    case 'output-nested-empty':
      if (
        hasExactKeys(value, ['expectedPropertyCount', 'kind']) &&
        positiveInteger(value.expectedPropertyCount)
      ) {
        return value as BaselineEvidence;
      }
      break;
  }
  throw new BaselineValidationError(`invalid baseline evidence for kind "${value.kind}"`);
}

/** Evidence in the canonical form a baseline persists: keyword and name sets deduplicated and sorted. */
function canonicalEvidence(evidence: BaselineEvidence): BaselineEvidence {
  if (evidence.kind === 'constraint-dropped' || evidence.kind === 'constraint-altered') {
    return { ...evidence, keywords: [...new Set(evidence.keywords)].sort() };
  }
  if (evidence.kind === 'required-dropped') {
    return { ...evidence, names: [...new Set(evidence.names)].sort() };
  }
  return evidence;
}

/**
 * UTF-16 code-unit order. Unlike `localeCompare` it is total and independent
 * of the host locale, so one set of entries serializes to the same bytes on
 * every machine.
 */
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareEntries(left: BaselineEntry, right: BaselineEntry): number {
  return (
    compareCodeUnits(left.adapter, right.adapter) ||
    compareCodeUnits(left.rule, right.rule) ||
    compareCodeUnits(left.path, right.path) ||
    compareCodeUnits(canonicalJson(left.evidence), canonicalJson(right.evidence))
  );
}

function entryIdentity(entry: BaselineEntry): string {
  return `${entry.adapter}\u0000${entry.rule}\u0000${entry.path}\u0000${canonicalJson(entry.evidence)}`;
}

function parseEntry(value: unknown): BaselineEntry {
  if (!isRecord(value) || !hasExactKeys(value, ['adapter', 'evidence', 'path', 'rule'])) {
    throw new BaselineValidationError(
      'each baseline entry must contain adapter, rule, path, evidence',
    );
  }
  if (typeof value.adapter !== 'string' || !isAdapterName(value.adapter)) {
    throw new BaselineValidationError(`unknown baseline adapter "${String(value.adapter)}"`);
  }
  if (
    typeof value.rule !== 'string' ||
    RUNTIME_RULES.has(value.rule) ||
    GROUND_TRUTH_RULES.has(value.rule)
  ) {
    throw new BaselineValidationError(`rule "${String(value.rule)}" is not baselineable`);
  }
  // A tool may be named '' — its path is the empty string.
  if (typeof value.path !== 'string') {
    throw new BaselineValidationError('baseline entry path must be a string');
  }
  const evidence = parseEvidence(value.evidence);
  const expectedRule = RULE_FOR_KIND[evidence.kind];
  if (value.rule !== expectedRule) {
    throw new BaselineValidationError(
      `baseline rule "${value.rule}" does not match evidence kind "${evidence.kind}"`,
    );
  }
  return {
    adapter: value.adapter as AdapterName,
    evidence,
    path: value.path,
    rule: expectedRule,
  };
}

/** Parse and validate a strict version-1 baseline document. */
export function parseBaseline(text: string): BaselineDocument {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BaselineValidationError('baseline is not valid JSON');
  }
  if (!isRecord(value) || !hasExactKeys(value, ['baselineVersion', 'entries'])) {
    throw new BaselineValidationError('baseline must contain only baselineVersion and entries');
  }
  if (value.baselineVersion !== 1) {
    throw new BaselineValidationError(
      `unsupported baselineVersion ${String(value.baselineVersion)}`,
    );
  }
  if (!Array.isArray(value.entries)) {
    throw new BaselineValidationError('baseline entries must be an array');
  }
  const entries = value.entries.map(parseEntry).sort(compareEntries);
  const identities = new Set<string>();
  for (const entry of entries) {
    const identity = entryIdentity(entry);
    if (identities.has(identity)) {
      throw new BaselineValidationError(
        `duplicate baseline entry for ${entry.adapter}/${entry.rule}/${entry.path}`,
      );
    }
    identities.add(identity);
  }
  return { baselineVersion: 1, entries };
}

/**
 * Serialize a deterministic canonical version-1 baseline: canonical evidence,
 * one entry per identity, sorted. Distinct findings can share an identity — a
 * dotted tool or property name makes two paths alike, and a tool listed twice
 * repeats its findings — and one entry acknowledges them all.
 */
export function serializeBaseline(document: BaselineDocument): string {
  const byIdentity = new Map<string, BaselineEntry>();
  for (const entry of document.entries) {
    const canonical = { ...entry, evidence: canonicalEvidence(entry.evidence) };
    byIdentity.set(entryIdentity(canonical), canonical);
  }
  const entries = [...byIdentity.values()].sort(compareEntries);
  return `${JSON.stringify(canonicalize({ baselineVersion: 1, entries }), null, 2)}\n`;
}

/**
 * Convert one rendering finding to its persisted identity, with canonical
 * evidence so it matches the entry a baseline stores for it; runtime and
 * ground-truth findings return null.
 */
export function baselineEntryFromFinding(
  adapter: AdapterName,
  finding: Finding,
): BaselineEntry | null {
  if (finding.path === null || !isBaselineEvidence(finding.evidence)) return null;
  return {
    adapter,
    evidence: canonicalEvidence(finding.evidence),
    path: finding.path,
    rule: finding.rule as BaselineableRuleId,
  };
}

/** Adapter comparison state consumed by reconciliation and update logic. */
export interface BaselineAdapterState {
  adapter: AdapterName;
  comparisonSucceeded: boolean;
  findings: Finding[];
}

export interface BaselineReconciliation {
  adapters: {
    acknowledgedFindings: Finding[];
    adapter: AdapterName;
    newFindings: Finding[];
  }[];
  baselineDiagnostics: BaselineDiagnostic[];
}

/** Partition current findings and report stale entries for successful selected comparisons. */
export function reconcileBaseline(
  baseline: BaselineDocument,
  states: BaselineAdapterState[],
): BaselineReconciliation {
  const baselineIdentities = new Set(baseline.entries.map(entryIdentity));
  const currentIdentities = new Set<string>();
  const adapters = states.map((state) => {
    const acknowledgedFindings: Finding[] = [];
    const newFindings: Finding[] = [];
    for (const finding of state.findings) {
      const entry = state.comparisonSucceeded
        ? baselineEntryFromFinding(state.adapter, finding)
        : null;
      const identity = entry === null ? null : entryIdentity(entry);
      if (identity !== null) currentIdentities.add(identity);
      if (identity !== null && baselineIdentities.has(identity)) {
        acknowledgedFindings.push(finding);
      } else {
        newFindings.push(finding);
      }
    }
    return { acknowledgedFindings, adapter: state.adapter, newFindings };
  });
  const successful = new Set(
    states.filter((state) => state.comparisonSucceeded).map((state) => state.adapter),
  );
  const baselineDiagnostics = baseline.entries
    .filter(
      (entry) => successful.has(entry.adapter) && !currentIdentities.has(entryIdentity(entry)),
    )
    .map((entry) => ({ adapter: entry.adapter, entry, kind: 'stale' }) as const);
  return { adapters, baselineDiagnostics };
}

/** Replace entries only for selected adapters whose rendered surface comparison succeeded. */
export function updateBaseline(
  baseline: BaselineDocument,
  states: BaselineAdapterState[],
): BaselineDocument {
  const replace = new Set(
    states.filter((state) => state.comparisonSucceeded).map((state) => state.adapter),
  );
  const entries = baseline.entries.filter((entry) => !replace.has(entry.adapter));
  for (const state of states) {
    if (!state.comparisonSucceeded) continue;
    for (const finding of state.findings) {
      const entry = baselineEntryFromFinding(state.adapter, finding);
      if (entry !== null) entries.push(entry);
    }
  }
  return parseBaseline(serializeBaseline({ baselineVersion: 1, entries }));
}

interface BaselineWriteOperations {
  rename: typeof rename;
  unlink: typeof unlink;
  writeFile: typeof writeFile;
}

/** Atomically replace a baseline through a same-directory temporary file. */
export async function writeBaselineAtomic(
  path: string,
  document: BaselineDocument,
  overrides: Partial<BaselineWriteOperations> = {},
): Promise<void> {
  const operations: BaselineWriteOperations = { rename, unlink, writeFile, ...overrides };
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let temporaryExists = false;
  try {
    await operations.writeFile(temporary, serializeBaseline(document), { flag: 'wx' });
    temporaryExists = true;
    await operations.rename(temporary, path);
    temporaryExists = false;
  } finally {
    if (temporaryExists) await operations.unlink(temporary).catch(() => {});
  }
}
