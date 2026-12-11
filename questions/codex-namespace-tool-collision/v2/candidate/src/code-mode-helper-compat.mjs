import {
  isCompletePatchEnvelope,
  normalizeApplyPatchDelimiters,
  unwrapFreeformToolInput,
} from './apply-patch-envelope.mjs';
import { declaresCodeModeExec } from './tools.mjs';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function unwrapPatchInput(value) {
  try {
    const parsed = JSON.parse(value);
    if (isPlainObject(parsed)) {
      if (typeof parsed.input === 'string') return parsed.input;
      if (typeof parsed.patch === 'string') return parsed.patch;
    }
  } catch {
    // Native custom calls carry the patch body directly.
  }
  return value;
}

export function compileCodeModeHelperInput(argumentsText, toolName) {
  if (typeof argumentsText !== 'string') return '';
  if (toolName === 'apply_patch') {
    const patch = normalizeApplyPatchDelimiters(unwrapPatchInput(argumentsText));
    return `const result = await tools.apply_patch(${JSON.stringify(patch)});\ntext(result);`;
  }
  let parsed = argumentsText;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    // Keep malformed provider text as data rather than executable source.
  }
  const args = isPlainObject(parsed) ? { ...parsed } : parsed;
  if (
    toolName === 'shell_command'
    && isPlainObject(args)
    && typeof args.command === 'string'
    && args.cmd === undefined
  ) {
    args.cmd = args.command;
    delete args.command;
  }
  if (toolName === 'write_stdin') {
    return `const result = await tools.write_stdin(${JSON.stringify(args)});\ntext(result);`;
  }
  return `const result = await tools.exec_command(${JSON.stringify(args)});\ntext(result);`;
}

export function resolveCodeModeHelperName(
  codeModeHelperName,
  toolName,
  argumentsText,
  namespace,
  declaredNames,
) {
  if (codeModeHelperName) return codeModeHelperName;
  if (toolName !== 'exec' || namespace !== undefined) return undefined;
  if (!declaresCodeModeExec(declaredNames)) return undefined;
  if (typeof argumentsText !== 'string' || argumentsText === '') return undefined;
  return isCompletePatchEnvelope(unwrapFreeformToolInput(argumentsText)) ? 'apply_patch' : undefined;
}
