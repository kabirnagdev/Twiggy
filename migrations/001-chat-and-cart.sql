-- Existing installations only. Preserve current carts, quotes and approvals.
BEGIN;
ALTER TABLE api_tokens
 ADD COLUMN IF NOT EXISTS chat_state jsonb NOT NULL DEFAULT '{}',
 ADD COLUMN IF NOT EXISTS chat_until timestamptz,
 ADD COLUMN IF NOT EXISTS turn_generation bigint NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS turn_until timestamptz;
CREATE SEQUENCE IF NOT EXISTS cart_revision START 1000000000000 MAXVALUE 9007199254740991 NO CYCLE;
ALTER TABLE carts ALTER COLUMN version SET DEFAULT nextval('cart_revision');
CREATE OR REPLACE FUNCTION invalidate_cart() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW.user_id<>OLD.user_id THEN RAISE EXCEPTION 'Cannot change cart owner'; END IF;
 UPDATE carts SET version=nextval('cart_revision') WHERE user_id=COALESCE(NEW.user_id,OLD.user_id);
 RETURN NULL;
END $$;
COMMIT;
