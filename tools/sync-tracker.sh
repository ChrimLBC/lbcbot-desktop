#!/bin/bash
# Copy the tracker's shared files (the face, and since VT-10 the arms and hands) from the web app (LBCBot-frontend) at a commit, and write src/shared/SOURCE.json (the commit and each
# file's sha256), which test/vtuber.test.js checks. Run after a change to them there: tools/sync-tracker.sh <frontend checkout> [<commit>]
set -euo pipefail
FE=${1:?frontend checkout}; REV=${2:-origin/main}
cd "$(dirname "$0")/.."
SHA=$(git -C "$FE" rev-parse "$REV")
FILES="util/avatar/trackFrame.js util/tracker/faceFrame.js util/tracker/armFrame.js util/tracker/faceTracker.js"
for f in $FILES; do git -C "$FE" show "$SHA:src/$f" > "src/shared/${f#util/}"; done
{
  printf '{\n    "from": "ChrimLBC/LBCBot-frontend",\n    "commit": "%s",\n    "files": {\n' "$SHA"
  n=0; for f in $FILES; do n=$((n+1)); d=${f#util/}; h=$(shasum -a 256 "src/shared/$d" | cut -d' ' -f1)
    printf '        "%s": { "from": "src/%s", "sha256": "%s" }%s\n' "$d" "$f" "$h" "$([ $n -lt $(echo $FILES | wc -w) ] && echo ,)"; done
  printf '    }\n}\n'
} > src/shared/SOURCE.json
echo "src/shared: the tracker at $SHA"
