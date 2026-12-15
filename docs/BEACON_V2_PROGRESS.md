# Beacon V2 progress

P01–P03 share one initial commit. Starting with P04, commit each task separately and pause for review. Open one pull request when all tasks in a phase are complete.

## Phase 0

### P01 · Production PostgreSQL credentials

Production Compose requires both `POSTGRES_PASSWORD` and `DATABASE_URL`. Supply them through the deployment environment or a private environment file. Set the raw password in `POSTGRES_PASSWORD` and percent-encode it in the connection URL. Within Compose, use host `postgres`, port `5432` and database `uptime-monitor`.

For an existing volume, PostgreSQL keeps the password stored in the database. During a maintenance window, stop database clients and use psql’s interactive `\password postgres` command as an authorized administrator. Update both deployment values to match and recreate the services. Verify application connectivity before resuming traffic. To recover from a mismatch, use the administrator session to set a fresh password and update both values again.

Scope: `docker-compose.prod.yml`. No schema migration. Production rotation is an operator action.

Verified with Docker Compose v2.40.2. Config validation passed with both test values supplied and rejected each missing or empty value. Awaiting review before P02.

### P02 · Restrict outbound monitor checks

The API accepts HTTP(S) monitor URLs. The worker checks literal addresses and all addresses returned by DNS at connection time. It gives validated answers directly to Node’s HTTP or HTTPS transport. HTTPS retains hostname and certificate verification. Each probe reads the first response headers and closes the connection. A redirect records the original 3xx as UP. Configure the final target URL to monitor the destination behind a redirect.

The worker enforces address restrictions at the application layer. Deployment-specific private services reachable at globally routable addresses need matching network egress rules. Restricted targets currently use the existing DOWN / UNKNOWN_ERROR result path.

Verified on Node 24.0.2 with 84 tests passing, including 18 P02 cases. The local HTTP fixture covered connection pinning, the Host header, redirects and a response body that stayed open. The API, worker and their workspace dependencies compiled. Deployment uses Node 20; live cloud routing and a production deployment were outside this check. Awaiting review before P03.

### P03 · Disable the global failed-jobs endpoint

Removed the dashboard route and its unscoped database query. Failed jobs lack a tenant ownership field, and the API has no admin authorization model. Worker and notifier processes still record failed jobs for operators. No migration is required.

Two authenticated route tests returned 200 before the fix. Both now verify a 404 and zero failed-job reads, with and without the job-type filter. All 86 tests passed and the API compiled. Awaiting review before P04.
