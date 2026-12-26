-- A user restriction only. Seed dishes have no verified vegan status.
ALTER TYPE diet ADD VALUE IF NOT EXISTS 'vegan';
