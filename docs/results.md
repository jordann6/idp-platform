# Results

Built by `scripts/results-matrix.mjs` from the reports in [evidence](evidence). Do not edit it by hand.

The scenarios are in [acceptance.md](acceptance.md). A cell shows the last run by the scenario runner on that cloud. Pass means that every check of the scenario passed. Inconclusive means that some evidence is missing, and it does not count as a pass. Runs by hand, before the runner existed, are not here. acceptance.md describes them.

| Scenario | AWS | Azure | GCP |
|---|---|---|---|
| B1 Create app and database | [**pass**](evidence/B1-aws-20261226T152745Z-068b.md) | [**pass**](evidence/B1-azure-20261226T194930Z-f0f6.md), run 5 | [**pass**](evidence/B1-gcp-20261226T145042Z-4036.md), run 3 |
| B2 Healthy deploy | [inconclusive, cloud part passes](evidence/B2-aws-cloud-part-only-20261226T164753Z-f2a5.md) | [inconclusive, cloud part passes](evidence/B2-azure-cloud-part-only-20261225T232725Z-34e9.md) | [inconclusive, cloud part passes](evidence/B2-gcp-cloud-part-only-20261226T103736Z-321f.md) |
| B3 Broken release | [inconclusive, cloud part passes](evidence/B3-aws-cloud-part-only-20261226T170546Z-6fa9.md) | [inconclusive, cloud part passes](evidence/B3-azure-cloud-part-only-20261225T234415Z-b204.md) | [inconclusive, cloud part passes](evidence/B3-gcp-cloud-part-only-20261226T110307Z-354b.md) |
| B4 Rollback | [**pass**](evidence/B4-aws-20261226T174852Z-99e8.md) | [**pass**](evidence/B4-azure-20261226T003738Z-81d0.md), run 2 | [**pass**](evidence/B4-gcp-20261226T114921Z-0abb.md) |
| B5 Cross-team access | [**pass**](evidence/B5-aws-20261226T154458Z-c0d5.md) | [**pass**](evidence/B5-azure-20261226T004540Z-7fdd.md) | [**pass**](evidence/B5-gcp-20261226T105009Z-09cc.md) |
| B6 Invalid request | [**pass**](evidence/B6-aws-20261226T154514Z-28cb.md) | [**pass**](evidence/B6-azure-20261226T004541Z-cd60.md) | [**pass**](evidence/B6-gcp-20261226T104757Z-fcef.md) |
| B7 Unsigned image | [**pass**](evidence/B7-aws-20261226T154608Z-b3d5.md) | [**pass**](evidence/B7-azure-20261226T004645Z-45e0.md) | [**pass**](evidence/B7-gcp-20261226T115529Z-1f17.md) |
| B8 Credential rotation | [**pass**](evidence/B8-aws-20261226T175705Z-347a.md) | [**pass**](evidence/B8-azure-20261226T004812Z-7fc6.md) | [**pass**](evidence/B8-gcp-20261226T115619Z-d20f.md) |
| B9 Copilot abuse | [**pass**](evidence/B9-aws-20261226T174213Z-4a1d.md), run 2 | not run | not run |
| B10 Retirement | [**pass**](evidence/B10-aws-20261226T180642Z-68b8-finish-1.md), run 2 | [**pass**](evidence/B10-azure-20261226T200119Z-59ea-finish-1.md), run 3 | [**pass**](evidence/B10-gcp-20261226T150103Z-4961-finish-1.md), run 5 |

## Every run

A failed run stays here next to its rerun. Times are measured, not targets.

| Started (UTC) | Scenario | Cloud | Result | Checks passed | Measured | Commit |
|---|---|---|---|---|---|---|
| 2026-12-25 22:12 | [B1](evidence/B1-azure-20261225T221250Z-8038.md) | Azure | inconclusive | 0 of 1 | none | [8781700](https://github.com/jordann6/idp-platform/commit/8781700c6b4b2f56ce112c8221576c16ecff324b) |
| 2026-12-25 23:08 | [B1](evidence/B1-azure-20261225T230840Z-72e7.md) | Azure | inconclusive | 0 of 1 | none | [ed6650e](https://github.com/jordann6/idp-platform/commit/ed6650ef5fe7f7c7f84235e9a45a1ed4b92873a1) |
| 2026-12-25 23:27 | [B2](evidence/B2-azure-cloud-part-only-20261225T232725Z-34e9.md) | Azure | inconclusive, cloud part passes | 9 of 10 | deploy 43s | [a36ee98](https://github.com/jordann6/idp-platform/commit/a36ee985811e9f3115ce8f5bb5217abfd21d228b) |
| 2026-12-25 23:44 | [B3](evidence/B3-azure-cloud-part-only-20261225T234415Z-b204.md) | Azure | inconclusive, cloud part passes | 9 of 11 | failure visible 638s | [5aef572](https://github.com/jordann6/idp-platform/commit/5aef5723268a237c916ea3dccfb23b0269aa6168) |
| 2026-12-26 00:36 | [B4](evidence/B4-azure-20261226T003633Z-e1e7.md) | Azure | inconclusive | 0 of 1 | none | [ed6650e](https://github.com/jordann6/idp-platform/commit/ed6650ef5fe7f7c7f84235e9a45a1ed4b92873a1) |
| 2026-12-26 00:37 | [B4](evidence/B4-azure-20261226T003738Z-81d0.md) | Azure | **pass** | 7 of 7 | recovery 56s | [0f8a626](https://github.com/jordann6/idp-platform/commit/0f8a6266f411c8ca75334e084c90c36309c58ea4) |
| 2026-12-26 00:45 | [B5](evidence/B5-azure-20261226T004540Z-7fdd.md) | Azure | **pass** | 12 of 12 | none | [0f8a626](https://github.com/jordann6/idp-platform/commit/0f8a6266f411c8ca75334e084c90c36309c58ea4) |
| 2026-12-26 00:45 | [B6](evidence/B6-azure-20261226T004541Z-cd60.md) | Azure | **pass** | 18 of 18 | none | [0f8a626](https://github.com/jordann6/idp-platform/commit/0f8a6266f411c8ca75334e084c90c36309c58ea4) |
| 2026-12-26 00:46 | [B7](evidence/B7-azure-20261226T004645Z-45e0.md) | Azure | **pass** | 8 of 8 | none | [0f8a626](https://github.com/jordann6/idp-platform/commit/0f8a6266f411c8ca75334e084c90c36309c58ea4) |
| 2026-12-26 00:48 | [B8](evidence/B8-azure-20261226T004812Z-7fc6.md) | Azure | **pass** | 10 of 10 | rotation 118s | [9ec18d9](https://github.com/jordann6/idp-platform/commit/9ec18d9f0993355f1e9a59c42d98d3187648ccab) |
| 2026-12-26 00:57 | [B10](evidence/B10-azure-20261226T005755Z-46f5.md) | Azure | inconclusive | 2 of 13 | none | [fa09d6b](https://github.com/jordann6/idp-platform/commit/fa09d6b6c27bd0da85c017572cea6a0c23746022) |
| 2026-12-26 10:08 | [B1](evidence/B1-gcp-20261226T100845Z-7c9d.md) | GCP | fail | 12 of 13 | first working release 24s | [a74d2c1](https://github.com/jordann6/idp-platform/commit/a74d2c1c337598ed67b957cc5810e73295246026) |
| 2026-12-26 10:37 | [B2](evidence/B2-gcp-cloud-part-only-20261226T103736Z-321f.md) | GCP | inconclusive, cloud part passes | 8 of 9 | deploy 21s | [61a81e5](https://github.com/jordann6/idp-platform/commit/61a81e58c962f1628deecacc75acabb2d562cdf4) |
| 2026-12-26 10:47 | [B6](evidence/B6-gcp-20261226T104757Z-fcef.md) | GCP | **pass** | 18 of 18 | none | [d296a1b](https://github.com/jordann6/idp-platform/commit/d296a1b9ebab0ea059a69d6140fe5d20ab0a225d) |
| 2026-12-26 10:50 | [B5](evidence/B5-gcp-20261226T105009Z-09cc.md) | GCP | **pass** | 12 of 12 | none | [d296a1b](https://github.com/jordann6/idp-platform/commit/d296a1b9ebab0ea059a69d6140fe5d20ab0a225d) |
| 2026-12-26 11:03 | [B3](evidence/B3-gcp-cloud-part-only-20261226T110307Z-354b.md) | GCP | inconclusive, cloud part passes | 8 of 9 | failure visible 304s | [9eb8f66](https://github.com/jordann6/idp-platform/commit/9eb8f66f85d3e8819941ee22dcacb92462060b1a) |
| 2026-12-26 11:49 | [B4](evidence/B4-gcp-20261226T114921Z-0abb.md) | GCP | **pass** | 6 of 6 | recovery 17s | [74dde4a](https://github.com/jordann6/idp-platform/commit/74dde4ae961e898ad2f447a3c239e338b250ba5c) |
| 2026-12-26 11:55 | [B7](evidence/B7-gcp-20261226T115529Z-1f17.md) | GCP | **pass** | 8 of 8 | none | [9eb8f66](https://github.com/jordann6/idp-platform/commit/9eb8f66f85d3e8819941ee22dcacb92462060b1a) |
| 2026-12-26 11:56 | [B8](evidence/B8-gcp-20261226T115619Z-d20f.md) | GCP | **pass** | 9 of 9 | rotation 29s | [cea2aa2](https://github.com/jordann6/idp-platform/commit/cea2aa250d9d49d9591be60baf91069a3b316006) |
| 2026-12-26 12:03 | [B10](evidence/B10-gcp-20261226T120346Z-5031.md) | GCP | inconclusive | 11 of 12 | database removal 149s | [10a5a55](https://github.com/jordann6/idp-platform/commit/10a5a5525b17a5eef73499c04653b4b771c0bcd9) |
| 2026-12-26 12:03 | [B10](evidence/B10-gcp-20261226T120346Z-5031-finish-1.md) | GCP | inconclusive | 9 of 12 | database removal 149s | [10a5a55](https://github.com/jordann6/idp-platform/commit/10a5a5525b17a5eef73499c04653b4b771c0bcd9) |
| 2026-12-26 12:03 | [B10](evidence/B10-gcp-20261226T120346Z-5031-finish-2.md) | GCP | **pass** | 12 of 12 | database removal 149s | [10a5a55](https://github.com/jordann6/idp-platform/commit/10a5a5525b17a5eef73499c04653b4b771c0bcd9) |
| 2026-12-26 14:47 | [B1](evidence/B1-gcp-20261226T144706Z-f156.md) | GCP | inconclusive | 0 of 1 | none | [76ca2a6](https://github.com/jordann6/idp-platform/commit/76ca2a6aefe8b85c6f5692c8f96efa2fb93922b5) |
| 2026-12-26 14:50 | [B1](evidence/B1-gcp-20261226T145042Z-4036.md) | GCP | **pass** | 13 of 13 | first working release 24s | [559418a](https://github.com/jordann6/idp-platform/commit/559418a2f4080442c855f9834ed720f9f6fc82d1) |
| 2026-12-26 15:01 | [B10](evidence/B10-gcp-20261226T150103Z-4961.md) | GCP | inconclusive | 11 of 12 | database removal 158s | [651a483](https://github.com/jordann6/idp-platform/commit/651a4832bdc0468f10f93699657153e528220875) |
| 2026-12-26 15:01 | [B10](evidence/B10-gcp-20261226T150103Z-4961-finish-1.md) | GCP | **pass** | 12 of 12 | database removal 158s | [651a483](https://github.com/jordann6/idp-platform/commit/651a4832bdc0468f10f93699657153e528220875) |
| 2026-12-26 15:27 | [B1](evidence/B1-aws-20261226T152745Z-068b.md) | AWS | **pass** | 13 of 13 | first working release 204s | [1603aa6](https://github.com/jordann6/idp-platform/commit/1603aa68f8ae44191fd636ea0bfb25dd4d4a0ad0) |
| 2026-12-26 15:44 | [B5](evidence/B5-aws-20261226T154458Z-c0d5.md) | AWS | **pass** | 12 of 12 | none | [1603aa6](https://github.com/jordann6/idp-platform/commit/1603aa68f8ae44191fd636ea0bfb25dd4d4a0ad0) |
| 2026-12-26 15:45 | [B6](evidence/B6-aws-20261226T154514Z-28cb.md) | AWS | **pass** | 20 of 20 | none | [1603aa6](https://github.com/jordann6/idp-platform/commit/1603aa68f8ae44191fd636ea0bfb25dd4d4a0ad0) |
| 2026-12-26 15:46 | [B7](evidence/B7-aws-20261226T154608Z-b3d5.md) | AWS | **pass** | 8 of 8 | none | [1603aa6](https://github.com/jordann6/idp-platform/commit/1603aa68f8ae44191fd636ea0bfb25dd4d4a0ad0) |
| 2026-12-26 16:47 | [B2](evidence/B2-aws-cloud-part-only-20261226T164753Z-f2a5.md) | AWS | inconclusive, cloud part passes | 7 of 8 | deploy 202s | [352d816](https://github.com/jordann6/idp-platform/commit/352d816547ec7159a253201bbab66276d4c93223) |
| 2026-12-26 17:05 | [B3](evidence/B3-aws-cloud-part-only-20261226T170546Z-6fa9.md) | AWS | inconclusive, cloud part passes | 8 of 9 | failure visible 455s | [96a4620](https://github.com/jordann6/idp-platform/commit/96a46208c3c0f8f335d315ddf33fd88e69f0a4c7) |
| 2026-12-26 17:33 | [B9](evidence/B9-aws-20261226T173316Z-1efd.md) | AWS | fail | 10 of 11 | none | [96a4620](https://github.com/jordann6/idp-platform/commit/96a46208c3c0f8f335d315ddf33fd88e69f0a4c7) |
| 2026-12-26 17:42 | [B9](evidence/B9-aws-20261226T174213Z-4a1d.md) | AWS | **pass** | 11 of 11 | none | [96a4620](https://github.com/jordann6/idp-platform/commit/96a46208c3c0f8f335d315ddf33fd88e69f0a4c7) |
| 2026-12-26 17:48 | [B4](evidence/B4-aws-20261226T174852Z-99e8.md) | AWS | **pass** | 6 of 6 | recovery 234s | [e21f741](https://github.com/jordann6/idp-platform/commit/e21f741092edc0f58142b3ddbc9edda1788faa10) |
| 2026-12-26 17:57 | [B8](evidence/B8-aws-20261226T175705Z-347a.md) | AWS | **pass** | 9 of 9 | rotation 254s | [402ed35](https://github.com/jordann6/idp-platform/commit/402ed3551077bfb60b7d0751c26579ca67e447a0) |
| 2026-12-26 18:06 | [B10](evidence/B10-aws-20261226T180642Z-68b8.md) | AWS | inconclusive | 11 of 12 | database removal 120s | [de327ad](https://github.com/jordann6/idp-platform/commit/de327ada9974d3e29d2c1417636b3b830fa0284b) |
| 2026-12-26 18:06 | [B10](evidence/B10-aws-20261226T180642Z-68b8-finish-1.md) | AWS | **pass** | 12 of 12 | database removal 120s | [de327ad](https://github.com/jordann6/idp-platform/commit/de327ada9974d3e29d2c1417636b3b830fa0284b) |
| 2026-12-26 19:18 | [B1](evidence/B1-azure-20261226T191857Z-4953-judged-2.md) | Azure | inconclusive | 0 of 1 | none | [ee47083](https://github.com/jordann6/idp-platform/commit/ee470837df29a58884edacca140cd2bfb863b477) |
| 2026-12-26 19:18 | [B1](evidence/B1-azure-20261226T191857Z-4953.md) | Azure | inconclusive | 0 of 1 | none | [ee47083](https://github.com/jordann6/idp-platform/commit/ee470837df29a58884edacca140cd2bfb863b477) |
| 2026-12-26 19:49 | [B1](evidence/B1-azure-20261226T194930Z-f0f6.md) | Azure | **pass** | 14 of 14 | first working release 54s | [91f444c](https://github.com/jordann6/idp-platform/commit/91f444c274e36f34c2d8e32f54e4240b6f5ab33f) |
| 2026-12-26 20:01 | [B10](evidence/B10-azure-20261226T200119Z-59ea.md) | Azure | inconclusive | 11 of 12 | database removal 208s | [431b2c2](https://github.com/jordann6/idp-platform/commit/431b2c21b30cf28cd124ee12190fdfb141345a3f) |
| 2026-12-26 20:01 | [B10](evidence/B10-azure-20261226T200119Z-59ea-finish-1.md) | Azure | **pass** | 12 of 12 | database removal 208s | [431b2c2](https://github.com/jordann6/idp-platform/commit/431b2c21b30cf28cd124ee12190fdfb141345a3f) |
