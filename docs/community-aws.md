# Deploy OpenGeo Studio to AWS

This guide installs a standalone OpenGeo Studio workspace in your AWS account. The
community command connects the existing CDK stacks, image builds, database
migrations, Cognito authentication and sealed Studio publisher.

The first profile uses **one installation per AWS account in `us-east-1`**, with
a generated CloudFront HTTPS address. It creates its own Cognito pool and
account-qualified buckets. You supply the AWS account, credentials, installation
name and budget notification address.

See [our deployment and Studio demo](community-deployments.md) for examples of
how the same components serve published work, an authenticated workspace and an
anonymous workbench. For managed hosting or enterprise support, see
[fee-based services](../SUPPORT.md#hosting-and-enterprise-support).

This creates your installation rather than transferring OpenGeo's main instance,
accounts, data, domains or credentials. The resources belong to your AWS account;
your operator manages them and ongoing operation. Follow the [operator handover scope](community-deployments.md#accept-and-hand-over-an-independent-installation)
to assign access, secrets, backups, upgrades, security, billing and data obligations;
the templates do not provide a managed service agreement.

## Architecture and operating costs

| Component | Deployment |
| --- | --- |
| Studio | Private S3 bucket, CloudFront with Origin Access Control, immutable releases |
| Identity | Account-owned Cognito pool and public PKCE client, invitation-based users |
| API | ARM64 Lambda container and API Gateway, forwarded through Studio `/api/*` |
| Spatial database | Aurora PostgreSQL 16/PostGIS, Data API, automatic pause/resume |
| Storage | Encrypted, versioned application and geodata buckets with Bucket Keys |
| Processing | SQS; optional ARM64 Fargate GIS worker and private network endpoints |
| Build inputs | Account-owned immutable ECR images and pinned dependency sources |

The profile keeps compute request-driven and retains durable data, encryption
keys and identity resources. AWS charges still include storage, backups, requests,
KMS, logs and network traffic. Aurora resumes when the application reads data;
pausing removes idle database compute charges while retained storage remains
billable. See [AWS automatic pause and resume](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html).

`withWorker: false` deploys Catalog, Projects, account permissions and API/Studio
workflows first. Referenced sources and browser operations can use this profile.
Enable `withWorker: true` for queued GIS conversions and server rendering. The
worker starts at zero tasks; **its five private interface endpoints have hourly
charges even when no worker task is running**. Inspect the synthesized resources
and AWS regional pricing before enabling it. Queued work requires the worker;
select the profile that supports your intended workflow.

Lambda SQS consumers can also use an optional [on-demand event gate](idle-event-workers.md).
The portable runtime, producer hook and configuration contract are included.
Configure the overlay for your own queues, mappings, roles and producer images;
the core installer does not arm it automatically. A gate wakes its existing
consumer for explicit work and disables polling after drain. Preserve target
maps and invoke grants during later API/controller updates. This does not remove
storage, endpoint, logging or active-job costs.

The budget email receives alerts; a budget is a notification threshold rather
than a spending cap. Build and reuse immutable images and application releases;
bundle Studio changes into one cutover and one invalidation.

## Prepare your workstation and account

Use Git, Node.js 24/npm, Python 3.13, AWS CLI v2, and rootless Podman. The API and
worker builds target `linux/arm64`; the publication compiler targets `linux/amd64`.
Build on compatible hosts or configure container emulation. Internet access is
needed for npm, pinned base images and assets, and the initial Observable build
cache. Lambda images use a single target architecture; see
[AWS container image requirements](https://docs.aws.amazon.com/lambda/latest/dg/images-create.html).

```bash
git clone https://github.com/categori-se/opengeo-community.git
cd opengeo-community
npm ci --prefix app
npm ci --prefix infrastructure
python3 -m venv .venv
.venv/bin/python -m pip install boto3
mkdir -p .opengeo
cp infrastructure/community.example.json .opengeo/aws-config.json
```

Use an authenticated AWS CLI profile for **your** account, for example through
your organization's IAM Identity Center setup. Edit `.opengeo/aws-config.json`:

```json
{
  "account": "123456789012",
  "region": "us-east-1",
  "name": "my-opengeo",
  "profile": "my-opengeo",
  "budgetAlertEmail": "operator@example.org",
  "withWorker": false
}
```

Replace the example account and email. The name becomes part of stack names and
the Cognito domain. Configuration contains identifiers, never secret values.
Keep `.opengeo/` private and out of Git. The wrapper discards inherited OpenGeo Studio
operator settings and verifies STS caller identity before each AWS step.

The deploying principal needs CloudFormation and CDK bootstrap/deployment-role
access, plus the service permissions represented in the synthesized templates:
IAM, KMS, S3, ECR, EC2/VPC, ECS, RDS, Secrets Manager, Cognito, Lambda, API Gateway,
CloudFront, SQS, CloudWatch/Logs and Budgets. Migration/owner steps need RDS Data
API and scoped secret access. Image publishing needs scoped ECR access. Review
these with your account administrator; runtime roles are defined by the stacks.

## Review locally

```bash
.venv/bin/python scripts/community-aws.py plan --config .opengeo/aws-config.json
.venv/bin/python scripts/community-aws.py synth --config .opengeo/aws-config.json
.venv/bin/python database/scripts/apply_migrations.py
npm --prefix infrastructure run build
```

`plan` and `synth` make no AWS calls. Before a Web endpoint exists, synthesis emits
the Web stack. After Web deployment, it also emits the Foundation; after image
builds, it includes the API and any selected worker stacks. Rerun synthesis at
those review points. The assembly is in `infrastructure/cdk.out`.

Every operational command prints an offline plan unless `--apply` is supplied.
CDK retains its IAM broadening review prompt. No deployment runs automatically
on a Git push.

## Install in stages

1. **Bootstrap CDK** using an explicit CloudFormation execution policy selected
   by your account administrator:

   ```bash
   .venv/bin/python scripts/community-aws.py bootstrap --config .opengeo/aws-config.json \
     --execution-policy-arn arn:aws:iam::123456789012:policy/OpenGeoDeployment --apply
   ```

   The policy must already exist. Standard CDK bootstrap creates its asset bucket,
   ECR repository and deployment roles. Review the
   [CDK bootstrap reference](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-bootstrap.html)
   for custom execution policies and organization permissions boundaries.

2. **Create the Web endpoint, then the Foundation**:

   ```bash
   .venv/bin/python scripts/community-aws.py web --config .opengeo/aws-config.json --apply
   .venv/bin/python scripts/community-aws.py foundation --config .opengeo/aws-config.json --apply
   ```

   The first command records the generated HTTPS address. Foundation binds its
   own Cognito callbacks and storage origins to that address. The Web endpoint
   becomes usable after the application release is uploaded in step 6.

3. **Build and push your images**:

   ```bash
   .venv/bin/python scripts/community-aws.py images --config .opengeo/aws-config.json --apply
   ```

   This builds the Lambda API and compiler, plus the worker when selected. Inputs
   identify an immutable ECR tag; a previously pushed matching image is reused.
   Exact digests are retained locally. `--component api`, `compiler` or `worker`
   selects a single component after a diagnosed build failure. Builds have a
   one-hour timeout per component; pushes have a thirty-minute timeout. Build
   logs show failures without silently launching repeated attempts.

4. **Initialize the database and runtime credentials**:

   ```bash
   .venv/bin/python scripts/community-aws.py database --config .opengeo/aws-config.json --apply
   ```

   The maintained migration runner verifies the baseline and raw migration
   checksums, initializes PostGIS and configures API/worker database roles. It
   reads secret values inside its process and passes passwords as bound Data API
   parameters. Its ledger preserves committed progress across interruptions.

5. **Deploy the runtime and attach its API to CloudFront**:

   ```bash
   .venv/bin/python scripts/community-aws.py runtime --config .opengeo/aws-config.json --apply
   .venv/bin/python scripts/community-aws.py web --config .opengeo/aws-config.json --apply
   ```

   The second Web update adds the exact API endpoint. API paths retain their own
   CloudFront behavior and cache settings. If you later enable the worker, build
   its image and repeat `runtime` with the same installation configuration.

6. **Build and publish Studio**:

   ```bash
   .venv/bin/python scripts/community-aws.py studio --config .opengeo/aws-config.json --apply
   ```

   This builds from source, renders your non-secret Cognito browser configuration,
   verifies sealed files and uploads an immutable release. The existing publisher
   updates the CloudFormation-owned release pointer and waits for one batched
   CloudFront invalidation. Keep the deployment record for rollback.

7. **Invite and establish the first account owner**. In the AWS Cognito console,
   select this installation's pool and create the intended owner with their exact
   email, marking it verified after verifying ownership. Use the invitation flow
   to set their password. Open `StudioUrl` from
   `.opengeo/aws/my-opengeo/web.outputs.json` and sign in. Then:

   ```bash
   .venv/bin/python scripts/community-aws.py owner --config .opengeo/aws-config.json \
     --email you@example.org --display-name 'Your Name' \
     --organization-name 'Your organization' --organization-slug your-organization --apply
   ```

   The command verifies that exact enabled Cognito user's email and establishes
   their account and initial content permissions through the maintained bootstrap
   transaction. Sign in again to load the account. Subsequent users use the normal
   account invitation and resource permission workflows.

8. **Inspect installation outputs**:

   ```bash
   .venv/bin/python scripts/community-aws.py status --config .opengeo/aws-config.json --apply
   ```

   This reads CloudFormation outputs and refreshes local metadata. It does not
   inspect secret values or constitute an application acceptance check.

## Verify the installation

Run one representative journey in your own deployment: sign in; register a small
supported source; open its Catalog preview; compose and save a Project; sign out
and reopen it; verify a second user sees only their permitted resources. With the
worker enabled, process one small upload and verify the resulting Layer renders.
Keep source custody and data licenses explicit.

Publication source editing is included. The standalone core profile deploys
Studio/API and optional GIS processing. Native Notebook/Framework build coordination
and public delivery use additional components in
`services/observable-*`, `services/api/src/opengeo_api/github_build_controller.py` and
`infrastructure/lib/*publisher*`. The optional phases below configure private
previews, an on-demand publisher and a trusted GitHub compiler route.
These integrations stay unadvertised until their
runtimes are configured. Track this work in the [roadmap](../ROADMAP.md).

### Trusted GitHub compiler configuration

The community source includes the manual `studio-framework-build.yml` workflow,
build-only IAM and compiler host. The explicit `github-build` phase now connects
these to the existing controller, dedicated database login and an account-scoped
GitHub App connection. Configuration alone does not activate publication builds.

`GitHubFrameworkBuildAccessStack.independentDeployment` specifies the installation's
resource prefix, separate application/archive buckets, database cluster, KMS key
and repository identity (`fullName`, numeric `id`, numeric `ownerId`, `private`).
The stack's existing properties specify the dedicated coordinator secret and ECR
repository ARNs. Resources must belong to the concrete installation account in
`us-east-1`. It references the existing GitHub OIDC provider and creates only an
IAM role; trust defaults off. Enabling trust requires read-back evidence of the
exact numeric repository/owner, immutable OIDC subject and environment restricted
to the single `studio-runtime-<runtimeSha>` branch at that commit. It grants no
GitHub App credential, publication, deployment or role-passing authority.

The workflow reads the following **repository-scoped** variables. Job admission
runs before environment variables become available, so environment-only values
cannot enable this path:

- `STUDIO_INDEPENDENT_BUILD_CONFIG`: a closed JSON object with `account`,
  `region`, `repository`, `repositoryId`, `ownerId`, `runtimeSha` and
  `compilerRepository`. The account is a 12-digit string, IDs are positive
  integers, the SHA is the reviewed 40-character commit, and the repository is an
  exact same-account ECR URI without a tag or digest.
- `STUDIO_GITHUB_BUILDS_ENABLED=true`: explicit execution admission.
- `STUDIO_GITHUB_FREE_EXECUTION_VERIFIED=true`: the operator has verified the
  repository's free runner eligibility or remaining allowance. This declaration
  does not measure usage or enforce a monthly allowance; disable admission when
  capacity is unknown or exhausted. No automatic trigger is installed.

Keep the existing `STUDIO_BUILD_*` settings consistent with that profile: the
dedicated coordinator database secret, cluster, buckets, KMS key, role and stage.
`STUDIO_COMPILER_ECR_REPOSITORY` must equal `compilerRepository`; the reviewed
primary digest and bounded digest allowlist remain explicit. Optional Artifact
and cache grants remain separate. The trusted host validates this same profile
through `OPEN_GEO_OBSERVABLE_INDEPENDENT_BUILD_CONFIG` before requesting AWS
authority or initializing dependencies. Independent builds accept canonical
OpenGeo source only (`source_mode=opengeo`); no source repository token is needed.

Execution uses the existing standard AMD64 runner with a 20-minute deadline and
no idle compiler host. The compiler still runs without credentials, networking,
pulls or elevated privileges. AWS storage, Data API, KMS and image-transfer costs
remain workload costs. Independent operator installation and live execution
acceptance remain open; do not infer them from local checks.

Add `nativeGitHubBuild` to the existing installation file after the core runtime
and account owner exist. Replace every example identity with your own:

```json
{
  "githubAppSecretArn": "arn:aws:secretsmanager:us-east-1:333333333333:secret:example/github-app-AbCd12",
  "coordinatorDatabaseSecretArn": "arn:aws:secretsmanager:us-east-1:333333333333:secret:example/compiler-AbCd12",
  "repository": {"fullName": "your-organization/opengeo", "id": 123, "ownerId": 456, "private": false},
  "runtimeSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "connection": {
    "id": "10000000-0000-4000-8000-000000000001",
    "organizationId": "10000000-0000-4000-8000-000000000002",
    "installationId": 789,
    "workflowId": 42
  },
  "enabled": false,
  "freeExecutionVerified": false
}
```

Use an existing account ID and a new stable connection UUID, or the exact identity
of the existing matching build grant. The helper rejects conflicting pins, a
disabled existing connection and a second enabled build grant. It never links or
mirrors a Publication source. The App needs access to this exact repository with
`contents: read` and `actions: write`; its secret uses the existing
`app_id`/`private_key_pem` JSON contract. The separate database secret contains the
`opengeo_observable_coordinator` username and a password, encrypted by the
Foundation application key. Keep secret values out of installation files. If the
App secret uses a customer-managed key, also supply its exact
`githubAppSecretKeyArn`. Otherwise it must use Secrets Manager's AWS-managed key.
Setup verifies actual secret encryption metadata against the runtime grants.

The optional helper reuses the API's credential and GitHub libraries. Install the
existing API dependencies into the operator's virtual environment, then plan the
phase:

```bash
.venv/bin/pip install -e services/api
.venv/bin/python scripts/community-aws.py github-build --config .opengeo/aws-config.json
```

Existing installations need refreshed Foundation outputs containing
`CommunityApplicationKmsKeyArn`; the normal `foundation` phase supplies it.
`synth --with-github-build` checks the configured dormant graph offline. Apply the
explicit setup only after reviewing its resources and workload budget:

```bash
.venv/bin/python scripts/community-aws.py github-build --config .opengeo/aws-config.json \
  --email you@example.org --apply
```

The phase verifies the account, retains intent and installs dormant resources.
It configures only the coordinator login against the current schema, then verifies
the exact enabled Cognito principal, existing account administrator and App access
to the repository, workflow file and runtime branch. The database transaction
registers or exactly reuses the grant and reads it back under runtime tenant
authority. Completed role setup and connection registration are reused after an
interruption; uncertain writes are reconciled without replacing history.
Ordinary installer steps restore execution admission only from a completed setup
receipt. Queues remain exported while admission is disabled.

The retained `github-build.repository-variables.json` is a **disabled template**.
Review and apply it to repository-scoped variables, configure the existing GitHub
OIDC provider and immutable environment/branch policy, and verify free capacity.
Only then set both GitHub admission variables to `true`, add `trustEvidencePath`
to the installation configuration and explicitly set `enabled` and
`freeExecutionVerified` to `true`. The trust file contains the five exact read-back
objects used by the IAM verifier: `repository`, `oidc`, `environment`, `policies`
and `ref`. Reapply `github-build` with the existing administrator's email.
New activation rechecks administrator and App authority while reusing unchanged
role setup. No workflow, variable, environment or GitHub permission is mutated
by this installer. To disable dispatch, set `enabled=false` and reapply this same
phase; existing connections and publication history remain.

Optional `artifactInputOrganizations` lists up to twelve explicit account UUIDs.
It adds exact retained-map reads and enables the API's existing Artifact build
path only with execution admission. The variable template then supplies the
installation's exact HTTPS API origin for live lease authorization. Page caching
is not configured by this phase.

The connection helper bounds its own work to four AWS metadata reads, one App
secret read, four GitHub requests and 32 database requests within 180 seconds.
The outer installer also verifies STS; coordinator-only role setup permits at most
32 requests within 180 seconds, including its caller check and secret read. Secrets Manager and Data API can invoke KMS internally, so direct request
counts are not a KMS usage measurement. Local checks run none of these services.

## Optional private-preview setup

After the core runtime exists, add `nativePreview` to your existing configuration:

```json
{
  "domainName": "preview.maps.example.org",
  "certificateArn": "arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012",
  "publicKeyPath": "preview-public.pem",
  "privateKeySecretArn": "arn:aws:secretsmanager:us-east-1:123456789012:secret:opengeo-preview-AbCd12"
}
```

This object is the value of `nativePreview`, alongside `account`, `name` and the
other existing settings. `publicKeyPath` is relative to the configuration file.
Supply one RSA public SPKI PEM of at least 2048 bits. The certificate and complete
secret ARN must belong to your installation account in `us-east-1`. The preview
hostname must be independent of OpenGeo's managed domains and distinct from Studio
and the API. An optional `publicMapsDomainName` enables a second preview alias;
the certificate must cover both names. Adding the object alone enables no resources.

Keep the matching private key in the referenced operator-owned secret, encrypted
with the Foundation data key. Its JSON has exactly `key_pair_id` and
`private_key_pem`. CloudFront assigns the public-key ID during deployment: initially
use a valid nonmatching placeholder, then update the secret with the
`ObservablePreviewCloudFrontKeyPairId` Foundation output. The API refuses signing
until the IDs match. Keep key material out of the repository, command arguments,
environment and logs. The installer validates the public key without fetching
the private secret. Key rotation requires a maintenance window; stop issuance and
allow existing 15-minute cookies to expire before replacement.

```bash
.venv/bin/python scripts/community-aws.py synth --config .opengeo/aws-config.json --with-preview
.venv/bin/python scripts/community-aws.py preview --config .opengeo/aws-config.json --apply
```

Review the offline assembly first. The explicit apply verifies your AWS account,
records preview intent, updates Foundation, API and Web in order, and uploads the
four authorization-shell files to the installation's versioned private bucket.
The shell accepts messages from that Studio origin only. The next normal `studio`
release includes the exact preview origins in browser configuration. Review the
emitted DNS handoff and verify certificate coverage, signer availability and
authorized/revoked access before directing your hostname to the distribution.

Retain `preview.intent.json` and `preview-shell.json` with the other deployment
records. Subsequent commands preserve the enabled configuration; removing or
changing it cannot silently remove preview resources. Use the explicit `preview`
phase for a deliberate configuration change. Repeating that phase reuses completed
shell writes and reconciles uncertain writes by checksum and object version before
continuing. A conflicting object or access failure stops without rewriting it.

The optional phase adds CloudFront delivery, private versioned S3 storage and
signing configuration, with their storage, request, secret and potential KMS costs.
It adds no compiler execution, running service or private interface endpoint.
The default core profile remains unchanged. Local checks exercise the real CDK
entrypoint, shell origins and interrupted-step recovery; they do not prove domain
ownership, issued certificate coverage or live delivery.

## Optional publication delivery setup

The publisher copies an approved build to an existing public delivery origin. It
uses the retained API image, its own function-only database login, SQS and Lambda.
It creates no compiler host, network endpoint, destination bucket or distribution.
Add a `nativePublication` object to the installation configuration, for example:

```json
{
  "publisherDatabaseSecretArn": "arn:aws:secretsmanager:us-east-1:123456789012:secret:opengeo-publisher-AbCd12",
  "destinations": [{
    "hostname": "public.maps.example.org",
    "bucket": "my-opengeo-public-pages",
    "distribution_id": "EXAMPLEDISTRIBUTION",
    "origin_id": "publication-pages",
    "origin_access_control_id": "EXAMPLEOAC"
  }],
  "enabled": false
}
```

Use a separate, existing secret in this account and region for
`opengeo_framework_publisher`, encrypted with the Foundation data key. Use the
normal database credential JSON described by the migration runner. API,
administrator and GIS worker credentials cannot substitute for this role.
Keep secret values out of the configuration. Destinations contain exact reviewed
hosting identities; the Studio distribution, private application/data/Studio
buckets, preview shell bucket and Studio/API/preview hosts are protected.

```bash
.venv/bin/python scripts/community-aws.py synth --config .opengeo/aws-config.json --with-publication
.venv/bin/python scripts/community-aws.py publication --config .opengeo/aws-config.json --apply
```

The initial offline synthesis shows a dormant consumer. Apply verifies your
account, records intent, deploys Foundation and the dormant publisher, then uses
the existing migration runner to configure and verify the dedicated login. Only
after that succeeds can an explicit `enabled: true` attach API dispatch and enable
queue consumption. The default is false. Subsequent commands retain these settings.
Keep `publication.intent.json` with deployment records: after an interrupted final
deployment, repeating the phase reuses successful role setup. Configuration changes
require this explicit phase. Queue exports remain available while an active API
transitions to the new settings.

Before enabling delivery, use the registration phase below to verify the
corresponding publication origin and its account authority. Self-service destinations
also need an authorized path prefix and reservation limit. The destination distribution must list the exact
hostname in its aliases and match the origin ID, bucket, OAC and active release
prefix in that record. Use a versioned private S3 bucket with SSE-S3 and OAC for
this profile; additional customer-managed destination KMS keys are not configured.
Retain existing paths, release history and source custody when setting up delivery.

Enabling consumption can process already approved queued work. First complete the
origin and compiler-runtime checks and review the intended configuration, then set
`enabled: true` and repeat the explicit `publication --apply` phase. The initial
offline synthesis describes dormant resources; changed configuration must pass
through the explicit phase before ordinary commands can use it.
Configuring this publisher alone does not establish a
working compilation or publication journey. Independent installation and real
authorized delivery acceptance remain open. Lambda, SQS, retained logs, storage,
delivery and potential KMS requests still have usage costs. No always-running
compute is added; each publication retains the existing single batched wildcard
invalidation and recovery behavior.

## Register publication addresses

Complete owner setup and the dormant publication phase first. Create a private
registration file, for example `.opengeo/public-origin.json`:

```json
{
  "id": "3fd569e5-e1c6-494a-85ed-96919cd6d002",
  "organizationId": "c319ca82-50fc-4576-9212-583037dbab82",
  "hostname": "public.maps.example.org",
  "selfServicePrefix": "/publications/",
  "projectReservationLimit": 0,
  "enabled": true
}
```

Choose a new UUID once for the origin and retain it. Use the existing account's
`organizationId`, returned by owner setup; use that origin's existing ID when
reconciling a prior registration. The hostname must select one exact destination
from `nativePublication.destinations`. This step creates no accounts, memberships,
hosting resources or publication jobs.

```bash
.venv/bin/python scripts/community-aws.py publication-origin \
  --config .opengeo/aws-config.json --registration .opengeo/public-origin.json \
  --email you@example.org --apply
```

The supplied email must identify an enabled, verified principal in this
installation's Cognito pool and an existing administrator of the selected active
account. AWS credentials alone do not establish application membership. The helper
also verifies same-account hosting, versioning, SSE-S3, blocked public S3 access,
the deployed CloudFront alias, selected REST origin, OAC and current release path.
This profile requires a dedicated distribution with default routing; additional
path cache behaviors are rejected. Verification preserves existing public content
and routing.

Successful registration appears in Studio's existing Publish address controls for
authorized users. `enabled` here makes this origin available for reservations;
publisher queue consumption remains controlled separately by
`nativePublication.enabled`. A limit of zero permits account administrators only.
A positive limit, up to 1000, delegates bounded reservations to existing project
publication authorities. Retired addresses still consume capacity. Reserved paths
and publication history remain retained.

The installer saves verified readback in `publication-origins.json`. An exact
rerun reconciles the existing record without another insert or generation change,
including after a successful database commit with interrupted readback. It uses
the current observed release pointer rather than resetting a bootstrap prefix.
Changing the enabled state, prefix or limit requires `expectedGeneration` from
the current receipt. Refresh the unchanged registration first if reservations or
publications have advanced that generation. Busy delivery and stale generations are rejected;
the prefix cannot change after any address has been reserved. A changed setting
advances generation once, invalidating reviews of the previous configuration.

The helper bounds metadata verification to seven AWS requests and database work
to 32 requests with a 180-second database deadline and rollback reserve. Service-side
KMS usage is not measured by those request counts. Registration publishes no
build, uploads no objects and creates no CloudFront invalidation. Local fixtures
and SQL checks qualify this implementation; independent live ownership, configured
delivery and admitted compiler acceptance still remain open.

Validation for this profile consists of local TypeScript/CDK checks, synthesized
resource/security assertions, migration plan/tests and sealed Studio release
checks. A new-account live AWS installation has yet to complete its representative
acceptance journey. Local development evidence is recorded in the
[development guide](community-development.md) and `COMMUNITY-RELEASE.json`.

## Operate, upgrade and recover

Keep the source commit, configuration, immutable image digests and `.opengeo/aws/`
metadata with your deployment records. Credentials remain in your normal AWS
credential store. Give access to those records only to installation operators.

Before upgrading, create an Aurora snapshot and verify your restore procedure.
Retain versioned S3 objects and manifests needed by existing Layers and
Publications. Database backups, S3 versioning and retained infrastructure are
separate recovery mechanisms; regularly test a restore into a separate account
or environment. Use [Aurora backup and restore](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Backups.html)
as the operational reference.

Review changes, run focused checks, rebuild only changed images, apply forward
migrations, deploy the affected runtime, and publish one Studio release. Existing
migration checksums stay immutable. After an interruption, diagnose the failure
and read the existing ledger/deployment record before resuming that step.

Roll Studio back to a retained release pointer from `studio-deployment.json`:

```bash
.venv/bin/python scripts/community-aws.py rollback --config .opengeo/aws-config.json \
  --release-origin /releases/opengeo-studio-YYYYMMDDhhmmss-0123456789ab --apply
```

Rollback restores the frontend and its sealed auth configuration; coordinate API
and schema compatibility separately. Keep older images and database snapshots
until the upgrade is accepted.

Durable resources use retention and database deletion protection. Removing stacks
therefore leaves billable storage, backups, secrets, encryption keys and identity
resources to manage explicitly. Inventory them and preserve data before retiring
an installation. The installer provides no automatic destructive teardown.

For help, use [community support](../SUPPORT.md). Include the source commit and
failed step with redacted output.
