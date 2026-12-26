# B3 Broken release on azure, INCONCLUSIVE. The cloud part alone is pass, which does not count for the release

Run 20261225T234415Z-b204, commit 5aef572, environment dev, 2026-12-25T23:44:15.175Z to 2026-12-26T00:35:55.615Z.

Left out of the cloud part, pipeline health gate, service page.

| Check | Expected | Observed | Result |
|---|---|---|---|
| broken release refused by the cloud | the new revision never becomes ready and the previous one stays the ready one | latest 0000003, ready 0000002 | pass |
| claim agrees with the cloud | not Ready and not Released until the cloud is ready on the change | the claim never read ready or released before the cloud was ready | pass |
| readiness checker agrees | azure-release-state is fresh and shows the same revisions as a direct read | checker not-ready, latest 0000003, ready 0000002. Azure latest 0000003, ready 0000002 | pass |
| failure reported | ReleaseReady reads False RolloutFailed, and still does at the end | RolloutFailed from 00:00:15Z, last seen RolloutFailed | pass |
| failure reason sanitized | no status message of this release carries a cloud identifier, and the failure says why | 0 of 495 readings carried an identifier, 0 of 385 failed readings gave no reason | pass |
| intended failure | the app log of the broken revision shows the migration failing with 23502 | found | pass |
| released once | one provider update, and none in the 15 minutes after the failure | 1 update(s), 0 after the failure, watched 15 minutes after 00:00:15Z | pass |
| previous release keeps serving | no request fails | 0 of 726 polls failed, longest gap 3s | pass |
| pipeline health gate | the deploy is not reported successful anywhere | the pipeline result was not read | not-observed |
| service page | the failure with a sanitized reason | the service page was not read | not-observed |
| clocks | this computer is within 30s of GitHub, corrected, and does not drift | 0.074s apart at the start, 0.67s at the end | pass |

- finding, not covered by the runner, a broken release of an app that is at zero replicas
- failure visible, 638s, from broken release merged to ReleaseReady reads RolloutFailed
- availability, 0 of 726 polls failed, longest gap 3s
- cleanup, not-run, the scenario leaves the service in place and created nothing else
