# Testing Requirements

For every implementation task:

1. Identify acceptance criteria and affected system behaviours.
2. Write or update relevant unit and integration tests.
3. Cover happy paths, edge cases, failure scenarios, and concurrency where applicable.
4. Test observable behaviour rather than internal implementation details.
5. Use real PostgreSQL and Redis instances for integration tests involving transactions, locking, queues, or distributed coordination.
6. Mock external services where appropriate, but do not mock the mechanism being tested.
7. Ensure tests are deterministic, isolated, and repeatable.
8. Run both new and existing tests before marking a task complete.
9. Never modify assertions merely to make failing tests pass.
10. Commit tests alongside their corresponding implementation.

At the end of each phase:

- Run the complete test suite.
- Add end-to-end tests for newly introduced workflows.
- Validate concurrency, failure recovery, and scalability where relevant.
- Report passed, failed, and skipped tests.
- Document untested scenarios and known limitations.

Do not create redundant tests or unnecessary tests for trivial refactoring. Prioritize meaningful coverage over test count or coverage percentages.

Apply these requirements to new work immediately. Defer a broad refactor of existing tests until the implementation work is complete.
