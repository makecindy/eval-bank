export function namespacedToolName(namespace, name) {
  return namespace ? `${namespace}__${name}` : name;
}

export function dottedToolName(namespace, name) {
  return namespace ? `${namespace}.${name}` : name;
}

const LEGACY_SHELL_BRIDGE_TOOL_NAMES = ['exec_command', 'shell_command'];
const CODE_MODE_HELPER_TOOL_NAMES = [
  ...LEGACY_SHELL_BRIDGE_TOOL_NAMES,
  'write_stdin',
  'apply_patch',
];

export const CODE_MODE_EXEC_TOOL_NAME = 'exec';

export function normalizeDeclaredToolName(name, declared) {
  if (!declared || !declared.has(CODE_MODE_EXEC_TOOL_NAME)) return name;
  if (declared.has(name)) return name;
  if (name === 'apply_patch') return CODE_MODE_EXEC_TOOL_NAME;
  if (LEGACY_SHELL_BRIDGE_TOOL_NAMES.some(legacy => declared.has(legacy))) {
    return name;
  }
  return CODE_MODE_HELPER_TOOL_NAMES.includes(name)
    ? CODE_MODE_EXEC_TOOL_NAME
    : name;
}

export function declaresCodeModeExec(declared) {
  if (!declared || !declared.has(CODE_MODE_EXEC_TOOL_NAME)) return false;
  return !LEGACY_SHELL_BRIDGE_TOOL_NAMES.some(legacy => declared.has(legacy));
}
