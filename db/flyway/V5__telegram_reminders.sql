CREATE TABLE mypet.bot_links (
 owner text PRIMARY KEY REFERENCES mypet.accounts ON DELETE CASCADE,
 chat text UNIQUE, ticket text UNIQUE, expires timestamptz, candidate text, candidate_name text
);
CREATE TABLE mypet.bot_zones (pet text PRIMARY KEY REFERENCES mypet.pets ON DELETE CASCADE, zone text NOT NULL);
CREATE TABLE mypet.bot_subs (
 pet text REFERENCES mypet.pets ON DELETE CASCADE, owner text REFERENCES mypet.accounts ON DELETE CASCADE,
 PRIMARY KEY(pet,owner)
);
CREATE FUNCTION mypet.clear_bot_sub() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM mypet.bot_subs WHERE pet=OLD.pet_id AND owner=OLD.member;
 RETURN OLD;
END $$;
CREATE TRIGGER bot_share_removed AFTER DELETE ON mypet.pet_shares FOR EACH ROW EXECUTE FUNCTION mypet.clear_bot_sub();

CREATE TABLE mypet.bot_jobs (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 pet text, owner text, course text NOT NULL, day date NOT NULL, slot text NOT NULL, kind text NOT NULL,
 due timestamptz NOT NULL, until_at timestamptz NOT NULL, sent boolean DEFAULT false,
 retry timestamptz, message_id bigint, mark jsonb,
 FOREIGN KEY(pet,owner) REFERENCES mypet.bot_subs ON DELETE CASCADE,
 UNIQUE(pet,owner,course,day,slot,kind)
);
CREATE INDEX bot_pending ON mypet.bot_jobs(due) WHERE NOT sent;
CREATE VIEW mypet.bot_recipients AS
 SELECT s.pet,s.owner,l.chat,z.zone,(p.owner=s.owner OR a.full_access=1) IS TRUE AS editable
 FROM mypet.bot_subs s JOIN mypet.bot_links l USING(owner) JOIN mypet.bot_zones z USING(pet)
 JOIN mypet.pets p ON p.id=s.pet LEFT JOIN mypet.pet_shares a ON a.pet_id=p.id AND a.member=s.owner
 WHERE l.chat IS NOT NULL AND (s.owner=p.owner OR a.member IS NOT NULL);

CREATE VIEW mypet.bot_schedule AS
 SELECT r.pet,r.owner,c.key AS course,d.day,t.slot,k.kind,
        times.at - k.lead_time AS due, times.at + k.grace AS until_at
 FROM mypet.bot_recipients r JOIN mypet.pets p ON p.id=r.pet
 CROSS JOIN LATERAL jsonb_each(p.data->'therapy') c
 CROSS JOIN LATERAL jsonb_array_elements_text(c.value->'times') t(slot)
 CROSS JOIN generate_series(-1,1) n
 CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE r.zone)::date+n AS day) d
 CROSS JOIN LATERAL (SELECT (d.day+t.slot::time) AT TIME ZONE r.zone AS at) times
 CROSS JOIN (VALUES ('early',interval '15 min',interval '0'),('due',interval '0',interval '10 min')) k(kind,lead_time,grace)
 WHERE d.day >= (c.value->>'startOn')::date AND d.day <= coalesce(nullif(c.value->>'endOn','')::date,'infinity')
 AND times.at BETWEEN now()-interval '10 min' AND now()+interval '24 hours';

CREATE FUNCTION mypet.queue_completion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.data->'therapyMarks' IS NOT DISTINCT FROM OLD.data->'therapyMarks' THEN RETURN NEW; END IF;
 INSERT INTO mypet.bot_jobs(pet,owner,course,day,slot,kind,due,until_at,mark)
 SELECT NEW.id,r.owner,m.value->>'therapyId',(m.value->>'day')::date,m.value->>'time','done',now(),'infinity',m.value
 FROM jsonb_each(NEW.data->'therapyMarks') m JOIN mypet.bot_recipients r ON r.pet=NEW.id
 WHERE m.value->>'actualTime' IS NOT NULL AND OLD.data->'therapyMarks'->m.key->>'actualTime' IS NULL
 ON CONFLICT(pet,owner,course,day,slot,kind) DO UPDATE SET mark=excluded.mark,due=now(),sent=false,retry=NULL;
 RETURN NEW;
END $$;
CREATE TRIGGER bot_completed AFTER UPDATE OF data ON mypet.pets FOR EACH ROW EXECUTE FUNCTION mypet.queue_completion();
GRANT SELECT,INSERT,UPDATE,DELETE ON mypet.bot_links,mypet.bot_subs,mypet.bot_zones,mypet.bot_jobs TO mypet_app;
GRANT SELECT ON mypet.bot_recipients,mypet.bot_schedule TO mypet_app;
GRANT USAGE ON SEQUENCE mypet.bot_jobs_id_seq TO mypet_app;
