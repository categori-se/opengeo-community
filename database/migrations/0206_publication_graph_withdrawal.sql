BEGIN;
-- Add precisely one managed graph file to the existing bounded withdrawal.
-- Retain all original-asset and native HTML proof/security predicates.
DO $$
DECLARE definition text;
BEGIN
 definition:=pg_get_functiondef('app.framework_publication_withdrawal_plan(jsonb,text,jsonb,boolean)'::regprocedure);
 IF strpos(definition,'jsonb_array_length(files)>516')=0
   OR strpos(definition,'jsonb_array_length(files)>8')=0
   OR strpos(definition,'IS DISTINCT FROM ''original-asset'')>512')=0
 THEN RAISE EXCEPTION 'Unexpected publication graph withdrawal projection'; END IF;
 definition:=replace(definition,'jsonb_array_length(files)>516','jsonb_array_length(files)>517');
 definition:=replace(definition,'IS DISTINCT FROM ''original-asset'')>512',
   'IS DISTINCT FROM ''original-asset'')>513');
 definition:=replace(definition,'jsonb_array_length(files)>8','jsonb_array_length(files)>9');
 EXECUTE definition;
END;
$$;
COMMIT;
