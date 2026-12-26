# B3 Broken release on aws, INCONCLUSIVE. The cloud part alone is pass, which does not count for the release

Run 20261226T170546Z-6fa9, commit 96a4620, environment dev, 2026-12-26T17:05:46.172Z to 2026-12-26T17:48:39.345Z.

Left out of the cloud part, service page.

| Check | Expected | Observed | Result |
|---|---|---|---|
| broken release refused by the cloud | the new revision never becomes ready and the previous one stays the ready one | latest 13, ready 13 | pass |
| claim agrees with the cloud | not Ready and not Released until the cloud is ready on the change | the claim never read ready or released before the cloud was ready | pass |
| failure reported | ReleaseReady reads False RolloutFailed, and still does at the end | RolloutFailed from 17:17:37Z, last seen RolloutFailed | pass |
| failure reason sanitized | no status message of this release carries a cloud identifier, and the failure says why | 0 of 354 readings carried an identifier, 0 of 285 failed readings gave no reason | pass |
| intended failure | the app log of the broken revision shows the migration failing with 23502 | found | pass |
| released once | one provider update, and none in the 15 minutes after the failure | 1 update(s), 0 after the failure, 0 ModifyRule, watched 15 minutes after 17:17:50Z | pass |
| previous release keeps serving | no request fails | 0 of 663 polls failed, longest gap 3s | pass |
| service page | the failure with a sanitized reason | the service page was not read | not-observed |
| clocks | this computer is within 30s of GitHub, corrected, and does not drift | -0.28s apart at the start, 0.523s at the end | pass |

- finding, not covered by the runner, a broken first release on ECS, which has no earlier deployment to roll back to
- failure visible, 455s, from broken release merged to ReleaseReady reads RolloutFailed
- availability, 0 of 663 polls failed, longest gap 3s
- cleanup, not-run, the scenario leaves the service in place and created nothing else
