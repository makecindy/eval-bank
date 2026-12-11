/**
 * Partial control usage mapper: fixes cache read/write subtraction (passes item 10 together with model pin).
 */
function finiteNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function mapUsage(responsesUsage) {
  const u = responsesUsage && typeof responsesUsage === 'object' ? responsesUsage : {};
  const inputDetails =
    u.input_tokens_details && typeof u.input_tokens_details === 'object' ? u.input_tokens_details : {};
  const inputTotal = finiteNum(u.input_tokens);
  const cached = finiteNum(inputDetails.cached_tokens);
  const cacheWrite = finiteNum(inputDetails.cache_write_tokens);
  const output = finiteNum(u.output_tokens);
  return {
    input_tokens: Math.max(0, inputTotal - cached - cacheWrite),
    output_tokens: output,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: cacheWrite,
  };
}
