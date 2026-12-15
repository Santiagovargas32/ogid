#!/bin/bash
set -eu
/runtime/bin/node --max-old-space-size=384 /probe/boundary.cjs "$1" "$2" "$3"
cd /work/backend
exec /runtime/bin/node --max-old-space-size=384 --require ./tests/testSetup.cjs --test --test-concurrency=1   ./tests/agentMigration019.test.js   ./tests/dashboardBootstrap.test.js   ./tests/marketWatchlistModel.test.js
