/**
 * Reference solution from makecindy/cindy (Apache-2.0), PR #15565 (04b6fd217d88):
 * packages/maker-shared/src/payloadSummary.ts, toolResultCompaction.ts, messageRender.ts
 */

const FIRST_NON_JSON_WHITESPACE = /[^ \t\n\r]/;

function readRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function projectToolResultPresentation(outer) {
  const result = outer.result;
  if (outer.ok !== true || result === null || typeof result !== 'object' || Array.isArray(result)) return outer;
  const inner = result;
  const projected = {
    ...inner,
    ...outer,
    ...(inner._xdt_render_image === false ? { _xdt_render_image: false } : {}),
  };
  if (inner.xdt_media_inline === true) {
    if (!Object.hasOwn(outer, 'xdt_image_url')) delete projected.xdt_image_url;
    if (!Object.hasOwn(outer, 'xdt_video_url')) delete projected.xdt_video_url;
  }
  return projected;
}

function parsePayloadJsonObject(value) {
  if (typeof value !== 'string') return null;
  const first = FIRST_NON_JSON_WHITESPACE.exec(value);
  if (!first || value[first.index] !== '{') return null;
  try {
    return readRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

export function tryParseJsonRecord(text) {
  if (!text) return null;
  const first = FIRST_NON_JSON_WHITESPACE.exec(text);
  if (!first || text[first.index] !== '{') return null;
  try {
    return readRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

export function parseToolResultPayload(text) {
  const outer = parsePayloadJsonObject(text);
  return outer ? projectToolResultPresentation(outer) : null;
}

export function extractPayloadTurnEndCardIds(text) {
  const parsed = parseToolResultPayload(text);
  return parsed?.xdt_card_turn_end === true && typeof parsed.xdt_card_id === 'string'
    && parsed.xdt_card_id.length > 0 && parsed.xdt_card_id.length <= 128
    ? [parsed.xdt_card_id]
    : [];
}
