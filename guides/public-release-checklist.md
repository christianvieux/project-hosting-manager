# PHM public release checklist

Company Website is the existing public release. Recipe, Famous Quotes,
Chapterlist, and File Sharing each need separate rollout authorization.
Use the [AWS runbook](../infra/README.md) and
[operations guide](operations.md) for the shared PHM host.

## Mandatory security and release gates

### Every application

- [ ] The owner confirms publication rights and approves the exact source
  commits, package digest, proposed infrastructure changes, and release window.
  Keep the live catalog unchanged until those approvals are recorded.
- [ ] An authorized PHM operator confirms the current DynamoDB lease phase and
  remaining UTC-day activation budget, records the existing rollback versions,
  and confirms resource headroom on the shared host. Keep the current limits.
- [ ] Restrict host bind mounts, secrets, origin identity, and cookie names to
  the app. Review an exact candidate Terraform plan for any required change and
  keep the Company rollback artifacts. Use disposable data for public HTTPS
  acceptance and finish with an independent EC2 stopped check.

### Recipe

- [ ] The database owner disables the exposed MongoDB user and creates an
  independently scoped user for an approved durable Recipe database. Provide
  its trusted TLS hostname, fixed IPv4 address, port, database name, permitted
  network source, and a tested database backup and restore. Approve egress
  strictly to that address and port. Existing host egress permits TCP 80 and 443.
- [ ] An authorized operator registers fresh SecureStrings
  `/phm/apps/recipe-app/MONGODB_URI` and `/phm/apps/recipe-app/SESSION_SECRET`.
  Use a single-host `mongodb://` URI with `tls=true` and a separately generated
  32-byte signing secret encoded as 64 lowercase hex characters. Record
  metadata and permission checks without retrieving values for review.
- [ ] Confirm SSM Agent 3.3.2746.0 or later, the exact version of
  `phm-install-recipe-app`, and the active host permissions boundary. Approve
  the exact document and instance for SSM, exact lease-table reads, the
  digest-keyed private S3 object, and the two SSM parameter reads plus scoped
  KMS decrypt if a customer-managed key protects the parameters.
  [AWS SSM interpolation requirements](https://docs.aws.amazon.com/systems-manager/latest/userguide/parameter-troubleshooting.html)
- [ ] Publish the reviewed archive and release catalog through the approved
  operator. Verify TLS, owner/non-owner CRUD, persistence across a new lease,
  Company restoration, and stopped EC2. [Recipe delivery instructions](operations.md#prepare-a-public-release-for-review)

### Famous Quotes

- [ ] The MongoDB owner retires exposed values and confirms a separate durable
  TLS database, restricted user, endpoint and permitted network source,
  retention, and a restore drill. Issue a new app-specific signing secret
  and invalidate historical sessions.
- [ ] Approve rate limits for login, registration, and writes and a separate
  installer, resource budget, and rollback path. Production integration must
  use approved TLS origins, Secure cookies, and the app-specific
  `phm.quotes.sid` allowlist. Set `PHM_QUOTES_CONFIG` to the protected settings
  file and use the HTTPS and TLS database settings from the local guide.
- [ ] On authorized HTTPS, repeat registration, login and logout, owner and
  non-owner quote actions, mobile navigation, list cap, and session and data
  persistence after restarting the app.

### Chapterlist

- [ ] The owner approves a clean database seeded from publishable catalog and
  news content, a retention policy, and backup and restore ownership. For
  the tested single-worker SQLite option, approve an existing encrypted
  persistent volume or directory outside the container and release tree.
  Mount only that directory for Django writes. Lock down access and monitor
  space. Use SQLite's online backup API, retain encrypted copies off the
  primary volume, and rehearse integrity checks, restore, and rollback before
  data migrations. Record recovery objectives and the backup destination.
  [Django deployment checklist](https://docs.djangoproject.com/en/5.2/howto/deployment/checklist/)
- [ ] Approve the production HTTPS hostname, fresh signing key, private release
  socket, and rate limits for account and review writes. Allow the session
  and CSRF cookies `phm_chapterlist_session` and `phm_chapterlist_csrf` for this
  release only. Verify Django deployment checks, migration and seed on the
  durable database, per-user bookshelf and review behavior, restart, and an
  independent restore.

### File Sharing

- [ ] The AWS credential issuer confirms revocation of the legacy keys and reviews their
  usage in CloudTrail. Confirm the affected S3 and DynamoDB resources and
  approve an authenticated owner model, an optional explicit share grant,
  object retention, and an exact temporary role policy. Keep signed
  transfer endpoints closed until those controls and durable storage exist.
- [ ] Approve reuse of a private bucket or prefix with Block Public Access,
  encryption, versioned objects, and exact-origin S3 CORS for POST and GET.
  Approve a scoped DynamoDB table or partition for conditional owner/state
  updates. Confirm quotas, request costs, uncompleted-upload cleanup,
  object-version cleanup, and metadata expiry before enabling transfers.
- [ ] Wire the frontend to the direct transfer sequence below. Test an object
  larger than 1 MiB, authorization and expiry denials, retries, and download
  after a restart using only approved storage.

### File Sharing direct transfer sequence

1. The signed-in browser sends filename, expected size and SHA-256 in a small
   PHM API request. The API creates an owner-bound pending record with a
   server-generated opaque transfer ID and S3 object key, conditional on that
   ID being unused.
2. The API returns a short-lived HTTPS S3 POST policy for that exact key,
   checksum, and allowable length. The browser sends file bytes directly to
   S3. Keep signed forms and URLs out of logs.
   [S3 SigV4 POST policy conditions](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-HTTPPOSTConstructPolicy.html)
3. The browser reports completion with the transfer ID. The API looks up the
   caller's pending record and verifies the stored key, S3 version, size, and
   checksum through object metadata before conditionally marking that version
   complete. Repeat completion returns the existing result.
4. The API issues short-lived HTTPS GET URLs for the exact verified version
   only after checking owner or explicit recipient authorization and expiry.
   Expired pending objects and obsolete versions are cleaned up by approved
   lifecycle rules and a scoped reaper. DynamoDB TTL is cleanup support,
   and the API enforces expiration on every request.

## Optional infrastructure improvements

- Consider a separate application hostname or certificate and additional
  monitoring only after the existing gateway and resource budget are measured.
- Consider PostgreSQL for Chapterlist after the owner confirms a concurrency
  or operational requirement and approves the backend migration and any cost.
- Consider S3 multipart uploads only if the approved 100 MiB single-object
  limit proves insufficient. Budget new capacity and recurring costs separately.
