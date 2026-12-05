# DocSnap module acceptance rehearsal

All seven module entry pages were reachable in the public smoke check. A page
loading is not evidence of sign-in, paid entitlements, or successful saves.

## Safety and prerequisites

- Use an isolated Vercel deployment, Clerk test instance, dedicated test
  database, and synthetic records. If exercising payment, use Stripe test
  mode only. Do not import any real documents or credentials into the preview.
- Check that both Vercel projects serving the production app and Stripe
  receiver use the intended identity and database configuration. The public
  DocSnap app currently loads a development Clerk instance. Discover the
  existing user population and data/entitlement ownership before any key
  change. Rehearse ID preservation or a verified mapping on synthetic records;
  do not export real users for this rehearsal.
- Existing scripts/verify* module scripts can write rows. Only run these
  against a disposable database, not the current production database.
- Using a test account, verify signed-out, confirmed no add-on, confirmed
  owned, and temporarily unavailable access outcomes. An unavailable
  check must never ask an existing customer to buy the module again.
  Independently test the server permission checks with isolated users.

## One core workflow per module

| Module | Synthetic happy-path check after sign-in |
| --- | --- |
| MeetingSnap | Process a short synthetic transcript, confirm results, save and reopen. Verify free/paid tier boundaries and export. |
| GarageSnap | Add an inventory item with a mock receipt/photo, save and reopen, then export. |
| ReceiptSnap | Extract a test receipt image, correct a field, save, reopen and search for it. |
| BillSnap | Extract a test bill, confirm it, mark it paid and reopen. Check actual notification delivery separately; saving reminder lead days is not proof of notification. |
| HomeSnap | Add an asset and warranty, save and reopen, then verify any related record links used in the test. |
| ContractSnap | Upload a synthetic text-bearing PDF, verify that extraction completes with expected terms, then save and reopen. Test a failed analysis separately from missing AI configuration. |
| BookSnap | Add a synthetic book/edition and a sourced note, save and reopen, and verify retrieval does not invent provenance. |

Record build SHA, deployment mode, expected result, actual result, and the
first failed step for each module. Do not mark a module ready until its
authenticated flow passes; record checkout and entitlement evidence separately.
