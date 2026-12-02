# Owner and administrator access

Implemented 2026-10-23 (Asia/Colombo). Updated 2026-12-02: General member removed.

## What is available

| Capability | Owner | Administrator |
| --- | --- | --- |
| PMS operational modules and property settings | Yes | Yes |
| Channel setup requests and development test-channel sync | Yes | Yes |
| View property staff access | Yes | Yes |
| Assign/remove Front Desk, Housekeeping and Finance | Yes | Yes |
| Appoint, demote or remove administrators | Yes | No |
| Change plan/trial metadata | Yes | No |

Roles belong to a property. The same account can administer one property and
have a department role at another. A property administrator does not become a
platform administrator or integration reviewer. Public registration uses only
name, email, password and mobile; it never assigns property permissions. Role
and employee-number fields have been removed from signup. New accounts have
no properties until they receive platform approval and create one, or receive
staff access from an existing hotel owner. Since 2026-10-28, creating properties
requires a separately approved account quota; hotel Owner/Admin roles alone do
not grant this. See [property creation approval](property-creation-approval.md).

Ownership cannot be reassigned through staff access or property settings.
Existing owners stay owners. Bare `member_ids` entries no longer grant access.
Owner/Admin sees these as **Role required** in Users & Access and can assign a
department role or remove them. They are excluded from that user's property list
and private property requests return 403. No accounts are deleted or silently
promoted. Historical activity records keep their original actor role.
Administrator IDs supplement `member_ids` and
cannot grant access without membership. Access changes and their audit records
are saved in a MongoDB transaction; role changes apply to the next API request
without waiting for a new JWT. Reload other open browser tabs to refresh labels.

Normal room, reservation and financial safeguards continue to apply to owners
and administrators. Removing access to one property does not remove an account
or its access to other properties.

## How to use it

1. Start/restart the backend with `npm run dev` in `hotelbackend` and the PMS
   frontend with `npm run dev` in `new-pms`, if they are not already running.
2. Sign in as the property's existing owner. Open **Your properties** (`/properties`).
3. Choose **Access** on that property's card, or open the hotel and choose
   **Settings → Users**. Both screens use the same persisted access records.
4. Enter an existing registered account's email and choose **Administrator**
   or a department role (**Front Desk**, **Housekeeping**, **Finance**), then choose
   **Grant access**. Housekeeping requires an active linked attendant.
5. For existing members, change the role using the selector beside their name.
   Use **Remove access** to revoke membership. The owner has no role selector
   or removal button.

## Manual acceptance test

Use separate browser profiles or a normal and private window so the owner and
staff sessions do not overwrite each other. Use a test property and accounts.

1. As owner, grant a second account Administrator access. Sign in with that
   account separately. Its property card and workspace show **Administrator**.
2. Open the property, reservations, housekeeping, finance and settings. Existing
   operations remain available, with the existing safety checks.
3. As administrator, open **Your properties → Access**. Add a third registered
   account as Front Desk and remove it. The administrator has no control
   to promote staff, demote/remove another administrator or remove the owner.
4. In administrator **Settings → Property → Property Info**, **Plan** and
   **On Trial** are disabled. Other property information can still be saved.
   The backend also rejects attempts to change plan/trial fields directly.
5. As owner, promote an existing member to Administrator, then demote them to
   Front Desk. Reload that user's page. Their Access button disappears,
   and direct access-management API requests fail with 403.
6. As owner, revoke the administrator. Their next property API request is denied.
   After reloading, the property is absent from their property list.
7. If that account has another property, verify its separate role still works.
8. As owner, check `GET /api/properties/:propertyId/audit-log`. Access grants, role changes
   and revocations include the verified acting account.

## Automated verification

Run `npm run check:access` for syntax, permission and HTTP authorization tests.
Run `npm test` for the complete backend suite. In `new-pms`, run
`npm run typecheck -- --incremental false` and `npm run build`.

Authorization HTTP tests use real Express/JWT handling with isolated model
fixtures. They do not change hotel data or demonstrate a live database commit.

Verification completed on 2026-10-23: the backend suite and focused access tests
passed; frontend TypeScript checks passed; browser checks with isolated API
fixtures verified Owner/Admin/member controls, role-change requests and mobile
dark-mode layout. Live database testing with the accounts above remains for
your local acceptance check. A production frontend build was not run against
the active development server.

## API

- `GET /api/properties`: includes each property's `role` and `permissions`.
- `GET /api/properties/:propertyId/my-access`: own role and permissions.
- `GET /api/properties/:propertyId/access`: staff list (Owner/Admin).
- `POST /api/properties/:propertyId/access`: `{email, role}`; role is required.
  Allowed roles: `administrator`, `front_desk`, `housekeeping`, `finance`.
  Missing roles and the removed `member` role return 400. Only the owner can
  grant `administrator`.
- `PATCH /api/properties/:propertyId/access/:userId`: `{role}`; Owner/Admin can
  change department roles or repair an unassigned membership; only owners change administrators.
- `DELETE /api/properties/:propertyId/access/:userId`: revoke access; only the
  owner can remove an administrator. The owner cannot be removed.

General member is no longer assignable and has no permissions. Existing
[Front Desk](front-desk-role.md), [Housekeeping](housekeeping-role.md) and
[Finance](finance-role.md) roles retain their department restrictions. The global
signup account role `user` remains separate from property permissions.

Plan/trial fields are existing property metadata. This change does not activate
subscription billing, payment processing or subscription property limits. Real
OTA integrations remain separate unfinished work.
