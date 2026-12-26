-- Better Auth core tables. Only the private auth adapter accesses these.
CREATE TABLE "user" (
 id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
 "emailVerified" boolean NOT NULL DEFAULT false, image text,
 "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL
);
CREATE TABLE account (
 id text PRIMARY KEY, "userId" text NOT NULL REFERENCES "user" ON DELETE CASCADE,
 "accountId" text NOT NULL, "providerId" text NOT NULL, password text,
 "accessToken" text, "refreshToken" text, "idToken" text, scope text,
 "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz,
 "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL,
 UNIQUE ("providerId","accountId")
);
CREATE TABLE session (
 id text PRIMARY KEY, "userId" text NOT NULL REFERENCES "user" ON DELETE CASCADE,
 token text UNIQUE NOT NULL, "expiresAt" timestamptz NOT NULL,
 "ipAddress" text, "userAgent" text, "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL
);
CREATE TABLE verification (
 id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL,
 "expiresAt" timestamptz NOT NULL, "createdAt" timestamptz, "updatedAt" timestamptz
);
CREATE TABLE api_tokens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL REFERENCES "user" ON DELETE CASCADE,
 digest bytea UNIQUE NOT NULL CHECK(octet_length(digest)=32),
 chat_state jsonb NOT NULL DEFAULT '{}', chat_until timestamptz,
 turn_generation bigint NOT NULL DEFAULT 0, turn_until timestamptz,
 issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '30 days',
 revoked_at timestamptz, CHECK(expires_at>issued_at)
);
CREATE INDEX token_owner ON api_tokens(user_id);
CREATE TYPE allergen AS ENUM ('egg','dairy','gluten','soy','tree_nut','peanut','shellfish','sesame');
CREATE DOMAIN allergy_list AS allergen[] CHECK (array_position(VALUE,NULL) IS NULL);
CREATE TYPE diet AS ENUM ('unknown','veg','egg','nonveg','jain','vegan');
CREATE TYPE knowledge AS ENUM ('unknown','known');
CREATE TYPE suitability AS ENUM ('unknown','yes','no');
CREATE DOMAIN paise AS bigint CHECK (VALUE>=0);
CREATE DOMAIN latitude AS numeric CHECK (VALUE BETWEEN -90 AND 90);
CREATE DOMAIN longitude AS numeric CHECK (VALUE BETWEEN -180 AND 180);
CREATE TABLE profiles (
 user_id text PRIMARY KEY REFERENCES "user" ON DELETE CASCADE,
 city text NOT NULL, diet_tag diet NOT NULL DEFAULT 'unknown',
 allergies allergy_list, budget paise
);
CREATE TABLE addresses (
 user_id text REFERENCES "user", id uuid DEFAULT gen_random_uuid(),
 address text NOT NULL, lat latitude NOT NULL, lng longitude NOT NULL, PRIMARY KEY(user_id,id)
);
CREATE FUNCTION valid_zone(zone_name text) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT EXISTS(SELECT FROM pg_timezone_names WHERE name=zone_name) $$;
CREATE TABLE restaurants (
 id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL,
 description text NOT NULL, lat latitude NOT NULL, lng longitude NOT NULL,
 rating numeric NOT NULL CHECK(rating BETWEEN 0 AND 5),
 price_band smallint NOT NULL CHECK(price_band BETWEEN 1 AND 4),
 is_open boolean NOT NULL DEFAULT false, timezone text NOT NULL CHECK(valid_zone(timezone)),
 delivery_fee paise NOT NULL DEFAULT 0
);
-- ISO weekday in restaurant local time. Split overnight shifts at midnight.
CREATE TABLE opening_hours (
 restaurant_id text REFERENCES restaurants, weekday smallint CHECK(weekday BETWEEN 1 AND 7),
 opens time, closes time NOT NULL CHECK(closes>opens), PRIMARY KEY(restaurant_id,weekday,opens)
);
CREATE TABLE dishes (
 id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants, name text NOT NULL,
 price paise NOT NULL, rating numeric NOT NULL CHECK(rating BETWEEN 0 AND 5),
 prep_minutes integer NOT NULL CHECK(prep_minutes>0), spice_level int NOT NULL CHECK(spice_level BETWEEN 0 AND 5),
 diet_tag diet NOT NULL DEFAULT 'unknown', jain_friendly suitability NOT NULL DEFAULT 'unknown',
 allergen_state knowledge NOT NULL DEFAULT 'unknown', allergens allergy_list,
 description text NOT NULL DEFAULT '', may_contain allergy_list NOT NULL DEFAULT '{}', available boolean NOT NULL DEFAULT true,
 sesame_verified boolean NOT NULL DEFAULT false,
 CHECK((allergen_state='known')=(allergens IS NOT NULL)), UNIQUE(restaurant_id,id)
);
CREATE TABLE modifiers (
 dish_id text REFERENCES dishes, id uuid DEFAULT gen_random_uuid(), name text NOT NULL,
 extra_price paise NOT NULL, diet_tag diet NOT NULL DEFAULT 'unknown',
 jain_friendly suitability NOT NULL DEFAULT 'unknown',
 allergen_state knowledge NOT NULL DEFAULT 'unknown', added_allergens allergy_list, available boolean NOT NULL DEFAULT true,
 sesame_verified boolean NOT NULL DEFAULT false,
 CHECK((allergen_state='known')=(added_allergens IS NOT NULL)), PRIMARY KEY(dish_id,id)
);
CREATE SEQUENCE cart_revision START 1000000000000 MAXVALUE 9007199254740991 NO CYCLE;
CREATE TABLE carts (
 user_id text PRIMARY KEY REFERENCES "user", id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 restaurant_id text NOT NULL REFERENCES restaurants, version bigint NOT NULL DEFAULT nextval('cart_revision') CHECK(version>0),
 UNIQUE(user_id,restaurant_id)
);
CREATE TABLE cart_items (
 user_id text, restaurant_id text NOT NULL, id uuid DEFAULT gen_random_uuid(), dish_id text NOT NULL,
 quantity integer NOT NULL CHECK(quantity>0), PRIMARY KEY(user_id,id), UNIQUE(user_id,id,dish_id),
 FOREIGN KEY(user_id,restaurant_id) REFERENCES carts(user_id,restaurant_id) ON DELETE CASCADE,
 FOREIGN KEY(restaurant_id,dish_id) REFERENCES dishes(restaurant_id,id)
);
CREATE TABLE cart_modifiers (
 user_id text, item_id uuid, dish_id text NOT NULL, modifier_id uuid,
 PRIMARY KEY(user_id,item_id,modifier_id),
 FOREIGN KEY(user_id,item_id,dish_id) REFERENCES cart_items(user_id,id,dish_id) ON DELETE CASCADE,
 FOREIGN KEY(dish_id,modifier_id) REFERENCES modifiers
);
CREATE FUNCTION invalidate_cart() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW.user_id<>OLD.user_id THEN RAISE EXCEPTION 'Cannot change cart owner'; END IF;
 UPDATE carts SET version=nextval('cart_revision') WHERE user_id=COALESCE(NEW.user_id,OLD.user_id);
 RETURN NULL;
END $$;
CREATE TRIGGER item_changed AFTER INSERT OR UPDATE OR DELETE ON cart_items FOR EACH ROW EXECUTE FUNCTION invalidate_cart();
CREATE TRIGGER modifier_changed AFTER INSERT OR UPDATE OR DELETE ON cart_modifiers FOR EACH ROW EXECUTE FUNCTION invalidate_cart();
CREATE VIEW cart_food AS
 SELECT i.user_id,i.id,i.dish_id,i.quantity,
 CASE WHEN d.allergen_state='known' AND NOT EXISTS
 (SELECT FROM cart_modifiers c JOIN modifiers m ON (m.dish_id,m.id)=(c.dish_id,c.modifier_id)
 WHERE (c.user_id,c.item_id)=(i.user_id,i.id) AND m.allergen_state='unknown')
 THEN d.allergens::allergen[] || d.may_contain::allergen[] || ARRAY(
 SELECT unnest(m.added_allergens) FROM cart_modifiers c JOIN modifiers m
 ON (m.dish_id,m.id)=(c.dish_id,c.modifier_id) WHERE (c.user_id,c.item_id)=(i.user_id,i.id))
 END AS allergens
 FROM cart_items i JOIN dishes d ON d.id=i.dish_id;
CREATE TABLE checkout_quotes (
 user_id text REFERENCES "user", id uuid DEFAULT gen_random_uuid(), cart_id uuid NOT NULL,
 cart_version bigint NOT NULL CHECK(cart_version>0), restaurant_id text NOT NULL REFERENCES restaurants,
 address_id uuid NOT NULL, address_snapshot text NOT NULL, total paise NOT NULL,
 expires_at timestamptz NOT NULL, confirmed_at timestamptz, reconfirmed_at timestamptz,
 line_snapshot jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(line_snapshot)='array'),
 snapshot_hash text CHECK(snapshot_hash ~ '^[0-9a-f]{64}$'),
 PRIMARY KEY(user_id,id), FOREIGN KEY(user_id,address_id) REFERENCES addresses,
 CHECK(confirmed_at IS NULL OR confirmed_at<expires_at),
 CHECK(reconfirmed_at IS NULL OR (confirmed_at IS NOT NULL AND reconfirmed_at>confirmed_at AND reconfirmed_at<expires_at))
);
CREATE FUNCTION protect_quote() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW)-'confirmed_at'-'reconfirmed_at') IS DISTINCT FROM (to_jsonb(OLD)-'confirmed_at'-'reconfirmed_at')
 OR (OLD.confirmed_at IS NOT NULL AND OLD.confirmed_at IS DISTINCT FROM NEW.confirmed_at)
 OR (OLD.reconfirmed_at IS NOT NULL AND OLD.reconfirmed_at IS DISTINCT FROM NEW.reconfirmed_at)
 THEN RAISE EXCEPTION 'Issue a new quote'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER frozen_quote BEFORE UPDATE ON checkout_quotes FOR EACH ROW EXECUTE FUNCTION protect_quote();
CREATE TABLE orders (
 user_id text, id uuid DEFAULT gen_random_uuid(), quote_id uuid NOT NULL,
 placed_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(user_id,id),
 UNIQUE(user_id,quote_id), FOREIGN KEY(user_id,quote_id) REFERENCES checkout_quotes
);
CREATE FUNCTION require_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 -- The trusted domain supplies its clock. Direct inserts default to database time.
 PERFORM 1 FROM checkout_quotes q JOIN carts c USING(user_id,restaurant_id)
 WHERE q.user_id=NEW.user_id AND q.id=NEW.quote_id AND q.cart_id=c.id AND q.cart_version=c.version
 AND q.confirmed_at<=NEW.placed_at AND q.expires_at>NEW.placed_at
 AND (q.total<=200000 OR q.reconfirmed_at<=NEW.placed_at)
 AND EXISTS(SELECT FROM cart_food WHERE user_id=q.user_id)
 AND NOT EXISTS(SELECT FROM cart_food WHERE user_id=q.user_id AND allergens IS NULL)
 FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid confirmation'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_order BEFORE INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION require_confirmation();
CREATE TABLE order_items (
 user_id text, order_id uuid, id uuid DEFAULT gen_random_uuid(), dish_id text NOT NULL REFERENCES dishes,
 quantity integer NOT NULL CHECK(quantity>0), unit_price paise NOT NULL,
 modifier_snapshot jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(modifier_snapshot)='array'),
 PRIMARY KEY(user_id,order_id,id), FOREIGN KEY(user_id,order_id) REFERENCES orders
);
CREATE TYPE order_state AS ENUM ('placed','accepted','preparing','dispatched','delivered','cancelled');
CREATE TABLE order_history (
 user_id text, order_id uuid, seq bigint GENERATED ALWAYS AS IDENTITY,
 status order_state NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(user_id,order_id,seq), FOREIGN KEY(user_id,order_id) REFERENCES orders
);
CREATE UNIQUE INDEX cancel_once ON order_history(user_id,order_id) WHERE status='cancelled';
CREATE FUNCTION enforce_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior order_state;
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'History is append only'; END IF;
 PERFORM 1 FROM orders WHERE user_id=NEW.user_id AND id=NEW.order_id FOR UPDATE;
 SELECT status INTO prior FROM order_history WHERE user_id=NEW.user_id AND order_id=NEW.order_id
 ORDER BY seq DESC LIMIT 1;
 IF NOT (CASE WHEN prior IS NULL THEN NEW.status='placed'
   WHEN prior='placed' THEN NEW.status IN ('accepted','cancelled')
   WHEN prior='accepted' THEN NEW.status='preparing'
   WHEN prior='preparing' THEN NEW.status='dispatched'
   WHEN prior='dispatched' THEN NEW.status='delivered'
   ELSE false END) THEN
   RAISE EXCEPTION 'Illegal transition from % to %',prior,NEW.status USING ERRCODE='TG409';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER order_machine BEFORE INSERT OR UPDATE OR DELETE ON order_history
 FOR EACH ROW EXECUTE FUNCTION enforce_transition();

