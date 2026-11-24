# PHM backlog

The standalone production milestone is complete for the supported workflow.
See the [handoff](handoff.md) for live evidence and the last observed AWS
state. These checks are for future approved sessions.

| ID | Priority | Change risk | Status | Area and purpose | Completion evidence and next action |
| --- | --- | --- | --- | --- | --- |
| HOST-005 | Low | Medium | Watchdog firing verified live | Host lifecycle. Confirm the full configured watchdog interval. | The installed timer powered off the guest on a shortened deadline. Schedule a bounded exercise of the full 65-minute interval only when needed. |
| HOST-004 | When needed | Medium | Verified local with mock provider | Production secrets. Confirm a declared SecureString arrives as a read-only file. | Isolation passed on EC2. For a future approved release that needs a secret, grant exact parameter access and verify delivery without logging the value. |
| OPS-003 | When needed | High | Recovery listener verified live | Legacy recovery. Exercise the separate command that restores the original fixture. | Company recovery served HTTPS and rollback inputs are retained. Review the pinned SSM command and verify an independent stopped check during an authorized exercise. |

## Separate portfolio work

Portfolio application deployment is paused. The
[public release checklist](../guides/public-release-checklist.md) tracks
its approval and security gates. The
[local portfolio guide](../guides/local-portfolio.md) covers existing
workspace packages. Older verification records remain in Git history.
