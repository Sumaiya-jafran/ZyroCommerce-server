-- Runs once when the local Postgres volume is first created (docker-compose.yml).
-- A separate database for integration tests, which empty their database between tests.
CREATE DATABASE zyrocommerce_test OWNER zyro;
