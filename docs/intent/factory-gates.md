# Factory own Gates

## Factory own Gates
 - [[NeverTestConfig]] Factory never test it's own config or prompt content - those are config not to be asserted in test 
 - [[TestIsNotLint]] No tests that could be done by linting or schema checks
 - [[FastSlowFacytory]] Factory leverages fastSlowConfig, where fast test ("minimum") is optimized from time to time to fit into 5 minutes, and rest of tests are organized in well names suites, < 5 mins it, with QA agent overlay explaining what behavir each suite tests
 - [[Cache]] Leverages a reputable framework to relay on local cache for test result  - do not retest if no changes in dep tree, shares cache between work trees
 - [[FastLint]] Typecheck, linting, schema checks of all configs are part of fast checks. 
 - [[FastSlowRotate]] fast slow setting are rotated between off (no slow testing at all), steer, and separate between launches 
