#!/usr/bin/env bash
# Run Cindy's transfer-baseline scenario on real de-identified task content and record the
# phone's RPC workload. The four helper files are copied into the Cindy checkout for the run
# and removed afterwards; tracked product files are never modified.
#
# Usage: scripts/o2-capture/run-capture.sh <cindy-checkout> <fixture.json> <out-dir>
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cindy="$(cd "$1" && pwd)"
fixture="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
out="$3"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
desktop="$cindy/apps/desktop"
tb="$desktop/src/test/transfer-baseline"
added=("$tb/realFixture.ts" "$tb/realScenarios.ts" "$tb/realCapture.bench.ts" "$desktop/vitest.real-capture.config.ts")
for f in "${added[@]}"; do
  if [ -e "$f" ]; then echo "refusing to overwrite $f" >&2; exit 1; fi
done
cleanup() { rm -f "${added[@]}"; }
trap cleanup EXIT
cp "$here/realFixture.ts" "$tb/realFixture.ts"
cp "$here/realCapture.bench.ts" "$tb/realCapture.bench.ts"
sed "s#from './fixture'#from './realFixture'#" "$tb/scenarios.ts" > "$tb/realScenarios.ts"
grep -q "from './realFixture'" "$tb/realScenarios.ts"
cat > "$desktop/vitest.real-capture.config.ts" <<'EOF'
import base from './vitest.transfer-baseline.config';
export default { ...base, test: { ...base.test, include: ['src/test/transfer-baseline/realCapture.bench.ts'] } };
EOF
cd "$desktop"
O2_REAL_FIXTURE="$fixture" O2_CAPTURE_OUT="$out" TRANSFER_BASELINE_PROFILE="${TRANSFER_BASELINE_PROFILE:-phone}" \
  pnpm exec vitest run --config vitest.real-capture.config.ts
git -C "$cindy" rev-parse HEAD > "$out/cindy-commit.txt"
