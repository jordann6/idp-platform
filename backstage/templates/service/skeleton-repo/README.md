# ${{ values.repoName }}

A web service for ${{ values.team }}, created by the idp-platform service template: the platform's reference app, a small C# (.NET 10) API that writes and reads PostgreSQL rows.

- `GET /healthz/live` answers while the process serves HTTP. `GET /healthz/ready` answers 200 only once migrations are applied and the database responds; the platform's health checks use it.
- `POST /items` with `{"name": "..."}` writes a row, `GET /items/{id}` and `GET /items` read them.
- Migrations are SQL files in `src/App/Migrations`, applied in name order at startup under an advisory lock, and only ever add to the schema, so the previous release keeps working after a rollback.
- The connection comes from the Database binding (`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_SSLMODE`, and `DB_PASSWORD` from ${{ values.cloud }}'s secret store). Nothing is configured in this repository.

Pull requests run the platform guardrails and the tests against PostgreSQL 17. A merge to main publishes a linux/amd64 and linux/arm64 image to ECR Public, runs `scripts/release-gate.sh` on that exact digest, then signs it and attests its CycloneDX SBOM with cosign keyless signing. The platform admits only images this repository's CI signed on main. To run a new build, use the deploy template in the portal with the digest from the job summary; it opens a pull request on idp-platform, and merging it updates the service on ${{ values.cloud }}.

Run the tests locally against any PostgreSQL 17:

    docker run -d --name pg -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1:5432:5432 postgres:17-alpine
    DB_HOST=127.0.0.1 DB_USER=postgres DB_NAME=postgres dotnet test --project tests/App.Tests
