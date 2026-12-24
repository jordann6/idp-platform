// The runner with short waits, for the live-path tests. The limits go in
// through main's own argument. No flag or variable of the real command can
// change them, and every report made here says environment test. PATIENCE is
// read here only, for a test that would wait long for something that never comes.
import { main } from '../lib/cli.mjs';

process.exitCode = await main(process.argv.slice(2), { limits: { pace: 0.08, patience: Number(process.env.PATIENCE ?? 0.12), grace: 0.6, retryWatch: 2.5, auditLag: { aws: 8, azure: 8, gcp: 8 }, auditWait: 180, logWait: 40 } });
