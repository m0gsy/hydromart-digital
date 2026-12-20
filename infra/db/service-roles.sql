-- DB-1: one login role per service, and one for the Postgres exporter, so a compromised service
-- reaches the rows of its own database and nothing else. Until now every service connected as
-- `hydromart`, the superuser: any of them could read and write every database and run what only a
-- superuser may (COPY ... PROGRAM).
--
--   hd_<service>  LOGIN; not a superuser, no BYPASSRLS, CREATEDB, CREATEROLE or REPLICATION. CONNECT and
--                 TEMPORARY on its own database only. In that database's public schema: USAGE, row
--                 privileges on tables, USAGE/SELECT/UPDATE on sequences, EXECUTE on functions. No CREATE
--                 (so no DDL) and no TRUNCATE; _prisma_migrations is read-only for it.
--   hd_exporter   LOGIN and pg_monitor, CONNECT on `postgres`: the one database postgres-exporter queries
--                 (docker-compose.prod.yml gives it a single DSN, no auto-discovery and no query file).
--
-- scripts/ensure-db-roles.sh pipes this file to psql as the superuser over the container's local socket
-- on EVERY deploy, after the migrations, so it is idempotent and puts back an attribute, a grant or a
-- password that drifted. test/integration/db-roles.mjs runs the same file against the CI stack with
-- throwaway passwords. Migrations and backups stay on the superuser, which owns every table: the default
-- privileges below cover a table a later migration creates, without another run.
--
-- The passwords come from the environment (\getenv), never from this file or a command line.

-- A statement here may carry a password; keep its text out of the server log. The first line is for one that
-- fails; the other two for one that works, which a log_statement of 'ddl' or a log_min_duration_statement of 0
-- (neither is set today) would write there in the clear.
SET log_min_error_statement = panic;
SET log_statement = 'none';
SET log_min_duration_statement = -1;

\getenv pw_auth HD_DB_AUTH_PASSWORD
\getenv pw_customer HD_DB_CUSTOMER_PASSWORD
\getenv pw_product HD_DB_PRODUCT_PASSWORD
\getenv pw_order HD_DB_ORDER_PASSWORD
\getenv pw_payment HD_DB_PAYMENT_PASSWORD
\getenv pw_delivery HD_DB_DELIVERY_PASSWORD
\getenv pw_depot HD_DB_DEPOT_PASSWORD
\getenv pw_loyalty HD_DB_LOYALTY_PASSWORD
\getenv pw_promo HD_DB_PROMO_PASSWORD
\getenv pw_referral HD_DB_REFERRAL_PASSWORD
\getenv pw_crm HD_DB_CRM_PASSWORD
\getenv pw_recommendation HD_DB_RECOMMENDATION_PASSWORD
\getenv pw_forecast HD_DB_FORECAST_PASSWORD
\getenv pw_payout HD_DB_PAYOUT_PASSWORD
\getenv pw_admin HD_DB_ADMIN_PASSWORD
\getenv pw_hr HD_DB_HR_PASSWORD
\getenv pw_exporter HD_DB_EXPORTER_PASSWORD

-- The roles: made when missing, then put back to exactly these attributes and this password.
SELECT 'CREATE ROLE hd_auth' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_auth') \gexec
ALTER ROLE hd_auth LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_auth';
SELECT 'CREATE ROLE hd_customer' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_customer') \gexec
ALTER ROLE hd_customer LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_customer';
SELECT 'CREATE ROLE hd_product' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_product') \gexec
ALTER ROLE hd_product LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_product';
SELECT 'CREATE ROLE hd_order' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_order') \gexec
ALTER ROLE hd_order LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_order';
SELECT 'CREATE ROLE hd_payment' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_payment') \gexec
ALTER ROLE hd_payment LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_payment';
SELECT 'CREATE ROLE hd_delivery' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_delivery') \gexec
ALTER ROLE hd_delivery LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_delivery';
SELECT 'CREATE ROLE hd_depot' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_depot') \gexec
ALTER ROLE hd_depot LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_depot';
SELECT 'CREATE ROLE hd_loyalty' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_loyalty') \gexec
ALTER ROLE hd_loyalty LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_loyalty';
SELECT 'CREATE ROLE hd_promo' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_promo') \gexec
ALTER ROLE hd_promo LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_promo';
SELECT 'CREATE ROLE hd_referral' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_referral') \gexec
ALTER ROLE hd_referral LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_referral';
SELECT 'CREATE ROLE hd_crm' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_crm') \gexec
ALTER ROLE hd_crm LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_crm';
SELECT 'CREATE ROLE hd_recommendation' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_recommendation') \gexec
ALTER ROLE hd_recommendation LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_recommendation';
SELECT 'CREATE ROLE hd_forecast' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_forecast') \gexec
ALTER ROLE hd_forecast LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_forecast';
SELECT 'CREATE ROLE hd_payout' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_payout') \gexec
ALTER ROLE hd_payout LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_payout';
SELECT 'CREATE ROLE hd_admin' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_admin') \gexec
ALTER ROLE hd_admin LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_admin';
SELECT 'CREATE ROLE hd_hr' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_hr') \gexec
ALTER ROLE hd_hr LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_hr';
SELECT 'CREATE ROLE hd_exporter' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hd_exporter') \gexec
ALTER ROLE hd_exporter LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_exporter';

-- postgres-exporter: the server's statistics (pg_monitor reads them, changes nothing) from the `postgres`
-- database. PUBLIC still holds CONNECT there; this keeps it if that is ever taken away.
GRANT pg_monitor TO hd_exporter;
GRANT CONNECT ON DATABASE postgres TO hd_exporter;

-- Each role opens its own database only. PUBLIC holds CONNECT and TEMPORARY on every database by default,
-- so any role could open any of them. Granted to the role before PUBLIC loses it, so the role never sees
-- a moment without it; `hydromart`, the owner, keeps its own.
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_auth TO hd_auth;
REVOKE ALL ON DATABASE hydromart_auth FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_customer TO hd_customer;
REVOKE ALL ON DATABASE hydromart_customer FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_product TO hd_product;
REVOKE ALL ON DATABASE hydromart_product FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_order TO hd_order;
REVOKE ALL ON DATABASE hydromart_order FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_payment TO hd_payment;
REVOKE ALL ON DATABASE hydromart_payment FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_delivery TO hd_delivery;
REVOKE ALL ON DATABASE hydromart_delivery FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_depot TO hd_depot;
REVOKE ALL ON DATABASE hydromart_depot FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_loyalty TO hd_loyalty;
REVOKE ALL ON DATABASE hydromart_loyalty FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_promo TO hd_promo;
REVOKE ALL ON DATABASE hydromart_promo FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_referral TO hd_referral;
REVOKE ALL ON DATABASE hydromart_referral FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_crm TO hd_crm;
REVOKE ALL ON DATABASE hydromart_crm FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_recommendation TO hd_recommendation;
REVOKE ALL ON DATABASE hydromart_recommendation FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_forecast TO hd_forecast;
REVOKE ALL ON DATABASE hydromart_forecast FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_payout TO hd_payout;
REVOKE ALL ON DATABASE hydromart_payout FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_admin TO hd_admin;
REVOKE ALL ON DATABASE hydromart_admin FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hydromart_hr TO hd_hr;
REVOKE ALL ON DATABASE hydromart_hr FROM PUBLIC;

-- Inside each database: rows, sequences and functions of the public schema, and nothing else. Nobody but
-- the owner may CREATE there (PostgreSQL 15 took it from PUBLIC; the REVOKE holds for a schema older than
-- that). The default privileges are for the tables, sequences and functions `hydromart`'s later migrations
-- create. _prisma_migrations takes its writes back last: the default privileges give a new one everything.
\connect hydromart_auth
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_auth;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_auth;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_auth;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_auth;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_auth;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_auth;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_auth' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_customer
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_customer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_customer;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_customer;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_customer;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_customer;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_customer;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_customer;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_customer' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_product
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_product;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_product;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_product;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_product;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_product;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_product;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_product;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_product' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_order
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_order;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_order;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_order;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_order;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_order;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_order;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_order;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_order' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_payment
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_payment;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_payment;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_payment;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_payment;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_payment;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_payment;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_payment;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_payment' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_delivery
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_delivery;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_delivery;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_delivery;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_delivery;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_delivery;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_delivery;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_delivery;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_delivery' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_depot
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_depot;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_depot;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_depot;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_depot;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_depot;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_depot;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_depot;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_depot' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_loyalty
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_loyalty;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_loyalty;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_loyalty;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_loyalty;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_loyalty;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_loyalty;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_loyalty;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_loyalty' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_promo
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_promo;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_promo;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_promo;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_promo;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_promo;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_promo;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_promo;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_promo' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_referral
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_referral;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_referral;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_referral;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_referral;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_referral;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_referral;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_referral;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_referral' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_crm
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_crm;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_crm;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_crm;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_crm;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_crm;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_crm;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_crm;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_crm' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_recommendation
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_recommendation;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_recommendation;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_recommendation;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_recommendation;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_recommendation;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_recommendation;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_recommendation;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_recommendation' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_forecast
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_forecast;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_forecast;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_forecast;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_forecast;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_forecast;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_forecast;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_forecast;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_forecast' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_payout
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_payout;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_payout;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_payout;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_payout;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_payout;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_payout;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_payout;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_payout' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_admin
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_admin;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_admin;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_admin;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_admin;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_admin' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

\connect hydromart_hr
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO hd_hr;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hd_hr;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hd_hr;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hd_hr;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hd_hr;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hd_hr;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO hd_hr;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM hd_hr' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec

-- Last, the proof: no hd_ role may be, or be able to become, what only a superuser is. This fails the run
-- (and with it the deploy) if one is a superuser, bypasses row security, creates databases, roles or
-- replication, owns a database, belongs to a superuser's role, or may touch the server's files or run a
-- program (COPY ... PROGRAM).
DO $$
DECLARE
  too_much text;
BEGIN
  SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname) INTO too_much
    FROM pg_roles r
   WHERE r.rolname ~ '^hd_'
     AND (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
          OR EXISTS (SELECT FROM pg_database d WHERE d.datdba = r.oid)
          OR EXISTS (SELECT FROM pg_roles s WHERE s.rolsuper AND s.oid <> r.oid AND pg_has_role(r.oid, s.oid, 'MEMBER'))
          OR pg_has_role(r.oid, 'pg_execute_server_program', 'MEMBER')
          OR pg_has_role(r.oid, 'pg_write_server_files', 'MEMBER')
          OR pg_has_role(r.oid, 'pg_read_server_files', 'MEMBER'));
  IF too_much IS NOT NULL THEN
    RAISE EXCEPTION 'DB-1: role(s) with more power than a service gets: %', too_much;
  END IF;
END
$$;
