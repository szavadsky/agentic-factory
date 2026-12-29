An infra retry no longer resets the live turn semaphores: turns already running keep counting, so the configured concurrency caps hold across gate-fix retries.
