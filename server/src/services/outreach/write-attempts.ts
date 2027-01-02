/**
 * RK9-1449: the writes of a refusal do not depend on each other. So each one runs also when
 * an earlier one failed, and the caller reports the failures at the end.
 *
 * Only for autocommit statements. In a transaction, the first failure ends all of them.
 */
export function separateWrites() {
  const failures: unknown[] = [];
  return {
    async attempt<T>(write: () => Promise<T>): Promise<T | undefined> {
      try {
        return await write();
      } catch (err) {
        failures.push(err);
        return undefined;
      }
    },
    anyFailed: () => failures.length > 0,
    throwIfAnyFailed(): void {
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, `${failures.length} writes of an opt-out failed`);
    },
  };
}
