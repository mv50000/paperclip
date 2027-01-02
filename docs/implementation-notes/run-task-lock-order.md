# Run and task row locks: hidden foreign-key order (RK9-1445)

Task mutations and Stop lock the task (`issues`) first and the run (`heartbeat_runs`) second.
Some writers lock in the other order, although their code does not name the task. These two are known
examples, and a test reproduces each one. Other tables with foreign keys to both rows can do the same:

- **Process identity at adapter start** (`persistHeartbeatRunProcessMetadata`). One transaction updates
  the run row twice: first the PID, then the event sequence. PostgreSQL checks all foreign keys of a row
  again when the same transaction updates it a second time. The second update thus asks for
  `KEY SHARE` on the task while the transaction holds the run.
- **Workspace operation insert** (`workspaceOperationService().createRecorder()`). One `INSERT` checks
  its foreign keys in the order of the constraints: run first, then task.

If Stop holds the task and waits for the run at that moment, PostgreSQL aborts one side with `40P01`.

- Stop is the victim: `cancelRun` runs its first transaction again, at most three attempts. Each attempt
  reads the run and its authority again. Before RK9-1445 the route answered 500.
- Stop is the victim later, when it saves the terminal status: nothing retries that transaction here.
- The writer is the victim: nothing retries it here. Upstream writes the identity and the event sequence
  in one `UPDATE`, which removes the second check.

To find such a holder, take the task lock in a test, try the run lock with `NOWAIT`, and read the query
of each session that `pg_blocking_pids` reports as blocked by you. Reading the code is not enough.
