# Factory own Gates

## Factory own Gates
 - [[NeverTestConfig]] Shipped and production configuration and prompts are checked, never tested. Checks cover schema, consistency and rendering (see ConfigSchemaValidation); no test asserts on their content.
    - Tests of parsing, layering and templating use test-only resources, with made-up flow, agent and alias names.
    - A test that names no config gets a test-only default, never the shipped one.
    - Renaming a shipped agent or flow, or rewording a prompt, breaks no test.
 - [[TestIsNotLint]] No tests that could be done by linting or schema checks
 - [[FastSlowFacytory]] Factory leverages fastSlowConfig, where fast test ("minimum") is optimized from time to time to fit into 5 minutes, and rest of tests are organized in well names suites, < 5 mins it, with QA agent overlay explaining what behavir each suite tests
 - [[Cache]] Leverages a reputable framework to relay on local cache for test result  - do not retest if no changes in dep tree, shares cache between work trees
 - [[FastLint]] Typecheck, linting, schema checks of all configs are part of fast checks. 
 - [[FastSlowRotate]] fast slow setting are rotated between off (no slow testing at all), steer, and separate between launches 
