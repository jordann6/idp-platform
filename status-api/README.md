# Status API

Read-only answers to one question, what is the state of my team's services. The contract is contracts/README.md and contracts/status-service.schema.json, and the design is in ADR-0031.md.

Nothing deploys this yet, and the image in manifests/status-api.yaml is a placeholder.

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
