#!/usr/bin/env node
'use strict';
if (process.argv.includes('--help')) {
  process.stdout.write('Usage: incomplete-cli\n  -p, --print\n  --model <model>\n');
  process.exit(0);
}
process.stderr.write('should not be called');
process.exit(1);
