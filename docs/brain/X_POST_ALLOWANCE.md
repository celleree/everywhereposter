# Draft X publishing allowance

`X_POST_ALLOWANCE_ENABLED` defaults to off. This change makes no customer charges and changes no Stripe prices, catalog, or non-X limit. Activate only in an approved release after reconciling the live payment tiers, publishing policy, and older in-flight X threads. Set the same flag on API and all publishing workers; a mixed deployment is not a valid enforcement window.

| Stored verified Stripe entitlement | Allowance for X post creates |
| --- | --- |
| Standard | $5 of estimated write usage each UTC calendar month |
| Team | $7 of estimated write usage each UTC calendar month |
| Pro and Ultimate | No app-imposed allowance on paid subscriptions; X's limits still apply |
| Active verified seven-day trial on any tier | $1 total, including across a month boundary |
| Unmapped / unknown | No allowance when enabled (including the legacy `LAUNCH_V1` paid checkout and lifetime/manual grants until explicitly mapped) |

The active trial branch requires a non-deleted Stripe-backed subscription plus the locally reconciled trial state and consumed eligibility. It stops after seven days from the saved subscription creation date if the Stripe status update hasn't arrived. It does not grant trial capacity based on a newly created organization's flags alone. Trial usage never resets for the workspace.

Metering uses the public [X list rates](https://docs.x.com/x-api/getting-started/pricing#write-operations): 15 milli-US dollars per non-URL create and 200 per URL-bearing create. It sums the root and each reply across all X accounts for a workspace. Plain-only versus link-only equivalents: Standard 333 or 25, Team 466 or 35, trial 66 or 5. Automatically published plug replies and edits using the create endpoint count. Native repost, upload, and read endpoints do not; their provider fees, actual URL classification, and total X spend are separate.

Scheduled destinations reserve a full thread before the first write; open reservations carry across month/entitlement changes to avoid overspending with delayed replies. Committed attempts count in the period where the write is attempted. A terminal workflow error releases only unused reservations. A provider write that might have reached X is kept charged and is not replayed automatically. Inspect any abandoned in-flight workflow before clearing its unused reservation; do not delete previously attempted rows. Existing X threads that started before the flag must finish or be reconciled before activation. No schema migration is required; entries use dedicated type namespaces in the existing Credits table and an organization-scoped PostgreSQL advisory transaction lock. The existing image/video credit paths query exact types; the new allowance does not debit those credits.

Release checklist: run a local PostgreSQL race test of two workers reserving the remaining allowance on different destinations, verify the blocked X destination is visible in the real publishing UI while another platform succeeds, and confirm the four current paid tiers and trial reconcile in staging. Include the X-namespaced Credits rows in any existing out-of-band hard-delete procedure for a workspace (the same existing foreign key applies). Those deployment checks and a live X API exercise are not part of this draft.
