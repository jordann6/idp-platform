# B2 Healthy deploy on azure, INCONCLUSIVE. The cloud part alone is pass, which does not count for the release

Run 20261225T232725Z-34e9, commit a36ee98, environment dev, 2026-12-25T23:27:25.824Z to 2026-12-25T23:43:48.472Z.

Left out of the cloud part, service page.

| Check | Expected | Observed | Result |
|---|---|---|---|
| running digest | the cloud serves a ready revision on the approved digest | revision 0000002 ready 43s after the merge | pass |
| claim agrees with the cloud | not Ready and not Released until the cloud is ready on the change | the claim never read ready or released before the cloud was ready | pass |
| good at the end | the last cloud and claim readings both show the release ready | cloud latest 0000002, ready 0000002, claim Ready True, Released | pass |
| readiness checker agrees | azure-release-state is fresh and shows the same revisions as a direct read | checker ready, latest 0000002, ready 0000002. Azure latest 0000002, ready 0000002 | pass |
| size change | the runtime has the new size | runtime went from 0.25 cpu 0.5Gi memory to 0.5 cpu 1Gi memory at 23:35:15Z | pass |
| scale to zero | no instance while idle, and the next request is served | idle at 23:43:19Z, next request HTTP 200 | pass |
| earlier row | row 1 reads back | HTTP 200 at 23:35:13Z | pass |
| service during the deploy | no request fails while the release rolls out | 0 of 24 polls failed, longest gap 3s | pass |
| service page | digest, revision, separate signals, scorecard and cost estimate with source and time | the service page was not read | not-observed |
| clocks | this computer is within 30s of GitHub, corrected, and does not drift | 0.115s apart at the start, -0.161s at the end | pass |

- finding, not covered by the runner, what the claim and the readiness checker say about a healthy app that is idle at zero replicas
- deploy, 43s, from deploy pull request merged to revision ready in the cloud
- availability, 0 of 24 polls failed, longest gap 3s
- cleanup, not-run, the scenario leaves the service in place and created nothing else
