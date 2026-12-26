# Status API

Read-only answers to one question, what is the state of my team's services. The contract is contracts/README.md and contracts/status-service.schema.json, and the design is in ADR-0031.md.

It is installed with make from bootstrap/k3s, not by Argo CD. It ran on the platform cluster in the live sessions of 2026-12-25 (Azure) and 2026-12-26 (GCP), and docs/acceptance.md records those runs.

```
make status-api-build     # on the laptop, tagged with this folder's git tree hash
make status-api-image     # copies it to the control plane, no registry
make status-api-install   # applies the manifests and asks the API as each team
make status-api-remove    # deletes all of it again
```

```
npm ci --prefix tests
status-api/scripts/check.sh           # unit tests, contract schema, admission policy, also a CI job
status-api/scripts/check-cluster.sh   # RBAC, routes, network, floods and memory on a throwaway kind cluster
```

To ask it by hand on a cluster that runs it:

```
TOKEN=$(kubectl -n team-demo create token status-caller --audience status.platform.jordandesigns.io)
kubectl -n status-api port-forward deployment/status-api 8080 &
curl -H "Authorization: Bearer $TOKEN" localhost:8080/v1/teams/team-demo/services
```

The recordings in tests/StatusApi.Tests/Fixtures come from the Composition render cases through tests/make-fixtures.mjs, which fills in the provider fields the cases leave out. The AWS readings in tests/StatusApi.Tests/Readings are built by the real checker's own code through tests/make-aws-readings.py, and check.sh fails when they no longer match it.
