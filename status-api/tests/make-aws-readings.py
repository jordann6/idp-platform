"""Prints readings that the real AWS readiness checker builds, for the tests.

The input is what ECS answers, in the shapes platform/aws-release-checker's own
tests record from 2026-12-23. scripts/check.sh fails when the committed copy
is no longer what the checker writes.

    python3 -B status-api/tests/make-aws-readings.py \
      > status-api/tests/StatusApi.Tests/Readings/aws.json
"""
import datetime as dt
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parents[2] / "platform/aws-release-checker"))
import checker  # noqa: E402

# One minute before the tests' clock.
NOW = dt.datetime(2026, 12, 24, 11, 59, tzinfo=dt.timezone.utc)
NAME = "idp-team-demo-web-a"
GAVE_UP = "ECS deployment circuit breaker: tasks failed to start."


def deploy(revision, rollout, status="PRIMARY", age=60, running=1, failed=0, reason=""):
    return {"status": status, "rolloutState": rollout, "rolloutStateReason": reason,
            "taskDefinition": f"arn:aws:ecs:us-east-1:ACCOUNT_ID:task-definition/{NAME}:{revision}",
            "createdAt": (NOW - dt.timedelta(seconds=age)).timestamp(),
            "desiredCount": 1, "runningCount": running, "pendingCount": 0, "failedTasks": failed}


def reading(*rounds, status="ACTIVE", name=NAME):
    """The checker's result after each round's deployments, the last one now."""
    old = {}
    for number, deployments in enumerate(rounds, 1):
        services = [{"serviceName": name, "status": status, "deployments": deployments},
                    {"serviceName": "idp-team-other-web-a", "status": "ACTIVE", "deployments": [deploy(9, "COMPLETED")]}]
        old = checker.build(services, old, NOW - dt.timedelta(seconds=15 * (len(rounds) - number)))
    return old


def gave_up(revision, status="ACTIVE"):
    return deploy(revision, "FAILED", status, running=0, failed=3, reason=GAVE_UP)


READINGS = {
    "ready-1": reading([deploy(1, "COMPLETED")]),
    "ready-2": reading([deploy(2, "COMPLETED")]),
    "pending-2": reading([deploy(2, "IN_PROGRESS", running=0), deploy(1, "COMPLETED", "ACTIVE")]),
    "failed-2": reading([gave_up(2, "PRIMARY")]),
    "not-ready-2": reading([deploy(2, "IN_PROGRESS", age=1200), deploy(1, "COMPLETED", "ACTIVE")]),
    # The failed deployment is still listed, and then it is gone.
    "rolling-back-to-1": reading([deploy(1, "IN_PROGRESS"), gave_up(2)]),
    "rolled-back-to-1": reading([deploy(1, "IN_PROGRESS"), gave_up(2)], [deploy(1, "COMPLETED")]),
    # A failure from before this release, which the checker still holds.
    "ready-2-after-1-failed": reading([deploy(0, "COMPLETED"), gave_up(1)], [deploy(2, "COMPLETED")]),
    "pending-2-after-1-failed": reading([deploy(0, "COMPLETED"), gave_up(1)], [deploy(2, "IN_PROGRESS")]),
    # An old failure of neither the primary deployment nor the requested one.
    "ready-1-after-3-failed": reading([deploy(1, "COMPLETED"), gave_up(3)], [deploy(1, "COMPLETED")]),
    "deleting-2": reading([deploy(2, "COMPLETED")], status="DRAINING"),
    "not-listed": reading([deploy(2, "COMPLETED")], name="idp-team-demo-web-b"),
}
print(json.dumps(READINGS, indent=2))
