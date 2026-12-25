/**
 * @file src/index.ts
 * Public programmatic API: run a crosscheck, or use the pieces (ground-truth
 * capture, invariant engine, adapters, report rendering) individually.
 */

export {
  claudeCodeAdapter,
  claudeCodeToolRenames,
  surfaceFromClaudeCodeBody,
} from './adapters/claude-code.js';
export { codexToolRenames, surfaceFromCodexBody } from './adapters/codex.js';
export { copilotToolRenames, surfaceFromCopilotBody } from './adapters/copilot.js';
export { crushToolRenames, surfaceFromCrushBody } from './adapters/crush.js';
export { geminiToolRenames, surfaceFromGeminiBody } from './adapters/gemini.js';
export { gooseToolRenames, surfaceFromGooseBody } from './adapters/goose.js';
export { ADAPTERS, DEFAULT_ADAPTERS, isAdapterName } from './adapters/index.js';
export { surfaceFromOpenApiDoc } from './adapters/mcpo.js';
export { opencodeToolRenames, surfaceFromOpencodeBody } from './adapters/opencode.js';
export {
  BaselineValidationError,
  baselineEntryFromFinding,
  parseBaseline,
  reconcileBaseline,
  serializeBaseline,
  updateBaseline,
  writeBaselineAtomic,
} from './baseline.js';
export {
  captureGroundTruth,
  runGroundTruthCanary,
  terminateGroundTruthSession,
} from './ground-truth.js';
export {
  buildFindings,
  compareSurface,
  depthLimitedPaths,
  groundTruthFindings,
  pairEmptyCapture,
} from './invariants.js';
export { renderHumanReport, toJsonReport } from './report.js';
export type { CrosscheckOptions } from './run.js';
export { CrosscheckUsageError, runCrosscheck } from './run.js';
export {
  CONSTRAINT_KEYWORDS,
  effectiveType,
  renderedPropertiesFromJsonSchema,
  renderedToolFromJsonSchema,
  resolveRef,
} from './schema.js';
export type * from './types.js';
export type { Exec, ExecResult } from './util/exec.js';
export { nodeExec } from './util/exec.js';
export { VERSION } from './version.js';
