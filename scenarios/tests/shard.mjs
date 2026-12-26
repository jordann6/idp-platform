// The test function the suites use, so that CI can run them in shards. With
// SCENARIO_SHARD=i/n (i from 0) a test file registers every nth test, counted
// in the order it declares them. Without it, every test runs. Every shard runs
// every file, so a new test or test file cannot fall between shards. A file
// that imports test from node:test instead runs whole in each shard. Declare
// tests in a fixed order, not inside a running test or after a race, because
// each shard counts for itself.
import { test as every } from 'node:test';

const asked = process.env.SCENARIO_SHARD || '0/1';
const [, index, total] = (asked.match(/^(\d+)\/(\d+)$/) ?? []).map(Number);
// A value that selects nothing would pass with no test run.
if (!(index < total)) throw new Error(`SCENARIO_SHARD=${asked} is not i/n with i below n`);

let seen = 0;
export function test(...args) {
  if (seen++ % total === index) return every(...args);
}
