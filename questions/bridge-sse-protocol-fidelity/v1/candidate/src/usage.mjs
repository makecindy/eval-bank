/**
 * Starter naive usage mapper: passes Responses `input_tokens` directly without subtracting
 * `cached_tokens` or `cache_write_tokens` (double-counting cached prompt tokens).
 */
export function mapUsage(responsesUsage) {
  const u = responsesUsage && typeof responsesUsage === 'object' ? responsesUsage : {};
  const inputDetails = u.input_tokens_details && typeof u.input_tokens_details === 'object'
    ? u.input_tokens_details
    : {};
  return {
    input_tokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
    output_tokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
    cache_read_input_tokens: typeof inputDetails.cached_tokens === 'number' ? inputDetails.cached_tokens : 0,
    cache_creation_input_tokens: 0,
  };
}
