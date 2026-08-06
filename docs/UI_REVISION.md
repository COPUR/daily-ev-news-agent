# Dashboard Interaction Audit

## Reduced interactions

| Previous friction | Revision | Result |
| --- | --- | --- |
| Many equally prominent dashboard tabs before first-run configuration | The default surface has three operational destinations: Setup, Review, and Operations. Specialist panels are in Advanced. | A new operator sees the required workflow first. |
| A global pipeline action invited an unconfigured run | The first-run action appears only after source, editorial, and health preflight. Ongoing runs live in Operations. | Configuration errors are caught before work begins. |
| Source creation required moving between forms and diagnostics | Setup validates the exact RSS or conservative scraper configuration before Save is available. | Validation and creation are one linear step. |
| Provider, language, character budget, and persona were spread across operational settings | The editorial profile saves them together, with a provider-specific secret field. | One decision point controls a draft's editorial shape. |
| X configuration was mixed with review and publication actions | The managed-account setup is separate; pipeline execution never posts. | Credential entry cannot cause an accidental post. |

## Intentional human approvals

- Secure configuration and credential changes require internal authentication.
- A source must be validated before it can be saved from Setup.
- Pipeline output is a newsletter draft, not an authorized publication.
- An editor authorizes a newsletter variant and approves each news item before
  selecting the existing `Rewrite + Post to X` action.

## Remaining advanced surfaces

Advanced contains source administration, full newsletter review, X preview,
logs, observability, recovery, configuration, and the specialist CPO/catalog
tools. These remain available without burdening the first-run path.
