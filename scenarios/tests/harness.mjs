// The runner with short waits, for the live-path tests. The limits go in
// through main's own argument. No flag or variable of the real command can
// change them, and every report made here says environment test.
import { main } from '../lib/cli.mjs';

process.exitCode = await main(process.argv.slice(2), { limits: { pace: 0.08, patience: 0.12, grace: 0.6, retryWatch: 2.5, auditWait: 60, logWait: 40 } });
