-- Ory Polis (enterprise SSO broker) keeps its connections in its own database.
-- Runs only when the Postgres volume is first created; on an existing volume run:
--   docker compose -f docker/docker-compose.dev.yml exec postgres createdb -U zeyoo polis
CREATE DATABASE polis;
