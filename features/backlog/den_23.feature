# GAP: Implementation tracked under Kaneo card DEN-23 (DDD-EDA-029); replaces generic backlog boilerplate to clear DEBT-DEN-A0D7B937
@DEN-23 @DDD-EDA-029 @UC-DEN-BACKLOG @DEN-FS-BACKLOG @DEN-F-23 @gap
Feature: Legacy HTTP routes invoke application ports and context-map guardrails close persistence bypasses
  As a platform architect maintaining DDD and hexagonal boundaries
  I want every HTTP route to invoke an application command or query port with zero direct Mongoose model imports
  So that persistence details stay inside infrastructure adapters and cross-context database access cannot recur

  @happy
  Scenario: HTTP routes delegate reads and writes exclusively through application command and query ports
    Given the legacy HTTP routers api, health, localLlm, pipeline, posts, sources, and system are routed behind application ports
    When the architecture boundary and context-map guardrails scan nodejs/src/routes and nodejs/src/services
    Then zero routes import mongoose or infrastructure/mongodb/models directly and the legacy route allowlist is empty

  @negative
  Scenario: Direct infrastructure/mongodb or cross-context persistence imports fail closed in boundary checks
    Given a route or bounded-context service introduces a direct import of infrastructure/mongodb/models or another context repository
    When the machine-readable context-map guardrail evaluates the import graph
    Then the guardrail exits non-zero with an explicit boundary violation naming the offending importer and target adapter

  @idempotency
  Scenario: Re-running architecture boundary guardrails on a compliant route graph produces deterministic zero-violation output
    Given all HTTP routes and bounded contexts satisfy the machine-readable context-map rules
    When the boundary guardrails run repeatedly against the unchanged module graph
    Then every run reports zero violations and leaves repository configuration files unchanged
