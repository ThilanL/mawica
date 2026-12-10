-- P2D LATER STEP L2 (PREPARED, NOT APPLIED). Run once, connected to database `postgres` as a member of the Entra administrator group
-- (mawica-pg-admins), after `az postgres flexible-server update --microsoft-entra-auth Enabled` (BILLING-WHAT-IF.md, step L2).
-- One login per human operator, named by handle and bound to the Entra OBJECT ID (not the UPN, which can be renamed or reused).
-- :operator_handle and :operator_oid are psql variables: psql -v operator_handle=owner-operator -v operator_oid=<GUID> -f this file.
SELECT * FROM pgaadauth_create_principal_with_oid(:'operator_handle', :'operator_oid', 'user', false, false);

-- The operator acts with exactly the application's privileges (no DDL, no superuser), through role membership.
\connect mawica
GRANT mawica_app TO :"operator_handle";
-- Operator sessions do NOT count against mawica_app's CONNECTION LIMIT 25 (the limit is per login role); give them their own small cap.
ALTER ROLE :"operator_handle" CONNECTION LIMIT 2;
ALTER ROLE :"operator_handle" SET statement_timeout = '30s';
ALTER ROLE :"operator_handle" SET idle_in_transaction_session_timeout = '45s';
-- MAWICA_OPERATORS then carries {"oid": "<operator_oid>", "handle": "<handle>", "roles": [...], "pgPrincipal": "<operator_handle>"}
-- and the billing job runs with MAWICA_OPERATOR_AUTH=pg-session: the CLI reads session_user and refuses the application roles.
