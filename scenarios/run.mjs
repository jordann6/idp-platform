#!/usr/bin/env node
// Runs one acceptance scenario on one cloud. Without --live it prints the
// plan and changes nothing. See scenarios/README.md.
import { main } from './lib/cli.mjs';

process.exitCode = await main(process.argv.slice(2));
