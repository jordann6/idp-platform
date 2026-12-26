# B2 Healthy deploy on gcp, INCONCLUSIVE. The cloud part alone is pass, which does not count for the release

Run 20261226T103736Z-321f, commit 61a81e5, environment dev, 2026-12-26T10:37:36.064Z to 2026-12-26T11:02:59.557Z.

Left out of the cloud part, service page.

| Check | Expected | Observed | Result |
|---|---|---|---|
| running digest | the cloud serves a ready revision on the approved digest | revision 00003-znd ready 21s after the merge | pass |
| claim agrees with the cloud | not Ready and not Released until the cloud is ready on the change | the claim never read ready or released before the cloud was ready | pass |
| good at the end | the last cloud and claim readings both show the release ready | cloud latest 00003-znd, ready 00003-znd, claim Ready True, Released | pass |
| size change | the runtime has the new size | runtime went from 1 cpu 512Mi memory to 1 cpu 1Gi memory at 10:45:10Z | pass |
| scale to zero | no instance while idle, and the next request is served | idle at 11:02:48Z, next request HTTP 200 | pass |
| earlier row | row 1 reads back | HTTP 200 at 10:45:09Z | pass |
| service during the deploy | no request fails while the release rolls out | 0 of 17 polls failed, longest gap 2s | pass |
| service page | digest, revision, separate signals, scorecard and cost estimate with source and time | the service page was not read | not-observed |
| clocks | this computer is within 30s of GitHub, corrected, and does not drift | 0.348s apart at the start, 0.391s at the end | pass |

- deploy, 21s, from deploy pull request merged to revision ready in the cloud
- availability, 0 of 17 polls failed, longest gap 2s
- cleanup, not-run, the scenario leaves the service in place and created nothing else
