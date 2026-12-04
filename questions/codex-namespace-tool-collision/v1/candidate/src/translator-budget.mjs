export const TRANSLATOR_MAX_TURN_BYTES = 16 * 1024 * 1024;
export const TRANSLATOR_MAX_CALL_ARGUMENT_BYTES = 8 * 1024 * 1024;

export class TranslatorBudgetExceededError extends Error {
  constructor(kind, limit) {
    super(`translator buffer limit exceeded (${kind}: ${limit} bytes)`);
    this.name = 'TranslatorBudgetExceededError';
    this.kind = kind;
    this.limit = limit;
  }
}

export function createTranslatorBudget(options = {}) {
  const maxTurnBytes = options.maxTurnBytes ?? TRANSLATOR_MAX_TURN_BYTES;
  let charged = 0;
  let disposed = false;
  return {
    chargeRetained(bytes, scope = { kind: 'retained_collectors' }) {
      if (disposed || !Number.isFinite(bytes) || bytes <= 0) return;
      if (charged + bytes > maxTurnBytes) {
        throw new TranslatorBudgetExceededError(scope.kind ?? 'retained_collectors', maxTurnBytes);
      }
      charged += bytes;
    },
    releaseRetained(bytes) {
      if (disposed || !Number.isFinite(bytes) || bytes <= 0) return;
      charged = Math.max(0, charged - bytes);
    },
    dispose() {
      disposed = true;
      charged = 0;
    },
  };
}
