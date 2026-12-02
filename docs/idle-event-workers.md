# Wake queue consumers on demand

An optional event gate lets a Lambda SQS consumer stop polling after its queue
drains. An authorized producer invokes the queue's gate, which schedules recovery,
enables the existing consumer and enqueues the original identity-only command.
The worker keeps its existing claims, duplicate protection, visibility timeout,
retries, dead-letter handling and concurrency limits.

This component is separate from the core installer. Configure it for each
selected queue in your own AWS account; installing the application alone does not
arm gates or disable consumers. The [AWS guide](community-aws.md) describes the
core installation. Existing queues, processing handlers and data remain in their
own stacks.

## Runtime and producer integration

Package [services/event-gate/handler.py](../services/event-gate/handler.py) as
`handler.py` in a Lambda ZIP, with handler `handler.lambda_handler`, Python 3.13,
ARM64, 128 MiB, a 60-second timeout and reserved concurrency **1**. The runtime uses
the AWS Python SDK; use a compatible SDK in the Lambda runtime or an explicitly
pinned deployment package. It needs no application database access or public
invocation endpoint.

Producer images include
[event_dispatch.py](../services/api/src/opengeo_api/event_dispatch.py) and the
narrow hook in
[processing_dispatch.py](../services/api/src/opengeo_api/processing_dispatch.py).
The helper uses the existing dispatcher's transport, credentials, timeout and
signing implementation. Its optional `OPEN_GEO_EVENT_GATE_TARGETS` environment
value maps exact queue URLs to gate ARNs. Unmapped queues and operations such as
`ChangeMessageVisibility` retain their normal SQS path.

For a mapped `SendMessage`, the helper validates the target's account and region,
signs a Lambda invocation using the validated function name, and requires an
asynchronous **202** acknowledgement. Rejection fails the dispatch; it does not
silently fall back to an asleep queue. An acknowledgement establishes admission
to Lambda's delivery path, rather than completion of the original job.

## Supply your own bindings

Keep bindings and before/after release records in private installation state,
outside the source repository. These identifiers are **synthetic examples**;
replace every account, function, queue, mapping and role with your exact resources.
One gate controls one existing mapping and queue. Producer gate names must match
`opengeo-…-event-gate`, as checked by the dispatch helper.

Set the gate's `OPEN_GEO_EVENT_GATE_CONFIG` to a JSON string with this shape:

```json
{
  "armed": false,
  "queue_url": "https://sqs.us-east-1.amazonaws.com/111111111111/opengeo-example-jobs",
  "queue_arn": "arn:aws:sqs:us-east-1:111111111111:opengeo-example-jobs",
  "mapping_id": "00000000-0000-4000-8000-000000000001",
  "worker_arn": "arn:aws:lambda:us-east-1:111111111111:function:opengeo-example-worker",
  "function_arn": "arn:aws:lambda:us-east-1:111111111111:function:opengeo-example-event-gate",
  "failure_queue_arn": "arn:aws:sqs:us-east-1:111111111111:opengeo-example-gate-failures",
  "scheduler_role_arn": "arn:aws:iam::111111111111:role/OpenGeoExampleGateScheduler",
  "schedule_group": "opengeo-example-gates",
  "schedule_prefix": "opengeo-idle-example-jobs",
  "commands": {"opengeo.example.command.1.0.0": "job_id"}
}
```

`commands` maps each accepted existing command schema to its UUID identity field.
Use the actual schema emitted by that queue's dispatcher; do not change the
worker's command format. The gate accepts exactly the schema key (`schema` or
`schema_version`) and that identity field, with a valid UUID and at most 8,192
UTF-8 bytes. URLs, arbitrary processing parameters and extra fields are rejected.

The corresponding producer setting is:

```json
{
  "https://sqs.us-east-1.amazonaws.com/111111111111/opengeo-example-jobs":
    "arn:aws:lambda:us-east-1:111111111111:function:opengeo-example-event-gate"
}
```

Set this map separately for every producer that sends to the selected queue,
including controllers that submit follow-up work. Merge it with existing routes
rather than replacing them. The existing dispatcher classes share the hook; a
new direct SQS sender must adopt it or explicitly wake the gate.

## Provision the optional overlay

Use your installation's infrastructure process to create the following resources
and exact permissions. Supply bindings from its outputs. The gate runtime and
this contract are portable; account-specific provisioning scripts and historical
image inventories are not required.

| Resource or principal | Required configuration and authority |
| --- | --- |
| Gate Lambda | Runtime settings above; IAM-only invocation; execution role trusted by `lambda.amazonaws.com`. |
| Failure queue | Encrypted SQS queue, 14-day retention and a policy denying insecure transport. Preserve the existing job queue's settings. |
| Lambda asynchronous delivery | Maximum event age 21,600 seconds, two function-error retries, failure destination set to the failure queue. |
| Scheduler group | Dedicated group containing only this overlay's one-shot checks. Choose a stable, unique prefix per queue. |
| Scheduler role | Trust `scheduler.amazonaws.com`, restricted to the account and exact schedule-group ARN; `lambda:InvokeFunction` on the gate and `sqs:SendMessage` on the failure queue. |
| Gate execution role: queue | `sqs:GetQueueAttributes` and `sqs:SendMessage` on the exact job queue; `sqs:SendMessage` on the failure queue. |
| Gate execution role: mapping | `lambda:GetEventSourceMapping` and `lambda:UpdateEventSourceMapping` on the exact mapping ARN. The handler also verifies its queue and worker identities. |
| Gate execution role: checks | `scheduler:CreateSchedule`, `scheduler:GetSchedule`, `scheduler:DeleteSchedule` on the group's `schedule_prefix-*` ARN pattern; `scheduler:ListSchedules` on `*` for discovery. |
| Gate execution role: role passing | `iam:PassRole` only for the Scheduler role, with `iam:PassedToService` set to `scheduler.amazonaws.com`. |
| Gate execution role: logs | Precreate its log group with bounded retention; allow `logs:CreateLogStream` and `logs:PutLogEvents` only within that group. |
| Each producer role | `lambda:InvokeFunction` only on its configured gate ARNs. Keep its existing unrelated permissions. |

Include key permissions required by the selected encryption configuration;
preserve the existing job queue's encryption and access policy. Do not grant a
browser or anonymous user permission to invoke gates. Retain the existing worker
concurrency ceiling independently from the gate's serialized control execution.

## Cut over without stranding work

1. Record exact consumer mapping, queue settings, producer image digests,
   environment routes and role policies. Refuse a concurrent image/configuration
   release; review versioned aliases explicitly.
2. Create the overlay with `armed: false`, leaving existing mappings enabled.
   Verify mapping identity, failure delivery, exact IAM scopes and SDK/runtime
   packaging before changing consumer behavior.
3. Release the helper and hook in every producer of each selected queue. Preserve
   the rest of each producer's source and configuration. Install its target map
   and exact invoke grants; verify all producers before arming a gate.
4. Set `armed: true` in each verified gate's configuration. Invoke it through
   authorized tooling with `{"schema":"opengeo.event-gate.check.v1"}` to begin
   drain observation. An empty queue can then sleep without losing future wake-up.
5. Observe the next real job through its existing ledger: accepted identity,
   worker processing, completion and subsequent drain. Do not manufacture a paid
   processing job merely to repeat an empty-queue check.

The handler counts visible, in-flight and delayed messages. Two empty observations
and a final follow-up protect the shutdown transition; new work recreates checks
and wakes the consumer. Checks are one-shot schedules with bounded delivery
retries and the same failure queue. When drained, the mapping is Disabled and no
future check remains. There is no recurring idle schedule or database scan.

Manual tools that intentionally send directly to a sleeping queue must also
invoke its gate with `{"schema":"opengeo.event-gate.wake.v1"}`, or use the
ordinary dispatcher. Investigate failure records and replay the same job identity,
preserving prior results and charges.

## Preserve configuration and recover

Future API, controller and infrastructure releases must retain the helper, target
map, invoke grants and gate/mapping relationship. A configuration update that
omits the map or its grants can strand work even while preserving the runtime
image. Preserve unrelated routes and reject conflicting existing target bindings.
An infrastructure controller must accept a Disabled consumer only when its
matching gate is correctly configured and armed.

For rollback, first disarm sleep, enable consumers and remove the selected gates'
future checks. Then restore recorded producer images/settings, refusing to
overwrite an intervening release. Preserve job queues, jobs, data, failure records
and logs. Retire a gate only after pending asynchronous events and useful recovery
evidence have been accounted for.

Disabled consumers avoid their routine idle SQS polls. First work can take several
seconds longer while the mapping starts. Active jobs still use Lambda, Scheduler,
SQS and workers; storage, logs, encryption and other service charges remain.
Measure realized costs in the installation rather than assuming zero idle cost.

## Offline checks

Run the ten control/dispatch tests from the repository root:

```bash
python3 -m unittest discover -s services/event-gate -p 'test_*.py'
```

They replace AWS boundaries and SDK imports, make no provider calls, and cover
recovery before enqueue, command rejection, drain races, timer removal, unmapped
queues and rejected/cross-account dispatch. The existing API test environment also
runs `services/api/tests/test_event_dispatch.py`, covering the signed function-name
path, account/region validation and rejected asynchronous delivery. Unit checks
do not establish a live job's processing or infrastructure permissions.
