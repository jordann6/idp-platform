# B2 Healthy deploy on aws, INCONCLUSIVE. The cloud part alone is pass, which does not count for the release

Run 20261226T164753Z-f2a5, commit 352d816, environment dev, 2026-12-26T16:47:53.888Z to 2026-12-26T16:55:28.831Z.

Left out of the cloud part, service page.

| Check | Expected | Observed | Result |
|---|---|---|---|
| running digest | the cloud serves a ready revision on the approved digest | revision 13 ready 202s after the merge | pass |
| claim agrees with the cloud | not Ready and not Released until the cloud is ready on the change | the claim never read ready or released before the cloud was ready | pass |
| good at the end | the last cloud and claim readings both show the release ready | cloud latest 13, ready 13, claim Ready True, Released | pass |
| size change | the runtime has the new size | runtime went from 256 cpu 512 memory to 512 cpu 1024 memory at 16:55:21Z | pass |
| earlier row | row 1 reads back | HTTP 200 at 16:55:17Z | pass |
| service during the deploy | no request fails while the release rolls out | 0 of 100 polls failed, longest gap 3s | pass |
| service page | digest, revision, separate signals, scorecard and cost estimate with source and time | the service page was not read | not-observed |
| clocks | this computer is within 30s of GitHub, corrected, and does not drift | -0.288s apart at the start, 0.607s at the end | pass |

- finding, not covered by the runner, a first release on ECS, healthy or broken
- deploy, 202s, from deploy pull request merged to revision ready in the cloud
- availability, 0 of 100 polls failed, longest gap 3s
- cleanup, not-run, the scenario leaves the service in place and created nothing else
