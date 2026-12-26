# B3 Broken release on gcp, INCONCLUSIVE. The cloud part alone is pass, which does not count for the release

Run 20261226T110307Z-354b, commit 9eb8f66, environment dev, 2026-12-26T11:03:07.930Z to 2026-12-26T11:45:51.018Z.

Left out of the cloud part, service page.

| Check | Expected | Observed | Result |
|---|---|---|---|
| broken release refused by the cloud | the new revision never becomes ready and the previous one stays the ready one | latest 00004-6sx, ready 00003-znd | pass |
| claim agrees with the cloud | not Ready and not Released until the cloud is ready on the change | the claim never read ready or released before the cloud was ready | pass |
| failure reported | ReleaseReady reads False RolloutFailed, and still does at the end | RolloutFailed from 11:15:20Z, last seen RolloutFailed | pass |
| failure reason sanitized | no status message of this release carries a cloud identifier, and the failure says why | 0 of 490 readings carried an identifier, 0 of 421 failed readings gave no reason | pass |
| intended failure | the app log of the broken revision shows the migration failing with 23502 | found | pass |
| released once | one provider update, and none in the 15 minutes after the failure | 1 update(s), 0 after the failure, watched 15 minutes after 11:15:20Z | pass |
| previous release keeps serving | no request fails | 0 of 584 polls failed, longest gap 3s | pass |
| service page | the failure with a sanitized reason | the service page was not read | not-observed |
| clocks | this computer is within 30s of GitHub, corrected, and does not drift | 0.127s apart at the start, -0.189s at the end | pass |

- failure visible, 304s, from broken release merged to ReleaseReady reads RolloutFailed
- availability, 0 of 584 polls failed, longest gap 3s
- cleanup, not-run, the scenario leaves the service in place and created nothing else
