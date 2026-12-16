-- 098 — profiles.phone : retrait d'INSERT et UPDATE au niveau colonne pour authenticated (défense en profondeur).
-- NON APPLIQUÉE. À appliquer en prod uniquement après go écrit de Yao.
--
-- Constat (prod, lecture seule, 16/12/2026) : authenticated a INSERT, UPDATE et DELETE sur toute la table
-- public.profiles (relacl authenticated=awd), donc aussi INSERT et UPDATE sur phone, phone_verified et
-- phone_linked_at. Ce n'est pas un droit voulu : le téléphone n'est écrit que par service_role après OTP
-- (/api/auth/verify-otp). Aujourd'hui, le trigger trg_0_protect_profile_privileged (086, SECURITY INVOKER)
-- neutralise ces écritures (INSERT → NULL, UPDATE → ancienne valeur). 098 ajoute une barrière au niveau des droits :
-- une session authenticated qui cite phone, phone_verified ou phone_linked_at reçoit « permission denied ».
--
-- Méthode : INSERT et UPDATE de table sont retirés à authenticated, puis rendus colonne par colonne sur toutes les
-- colonnes SAUF phone, phone_verified et phone_linked_at. La liste est calculée depuis pg_attribute (pas de liste figée).
-- DELETE sur profiles n'est pas touché (hors périmètre ; voir la description de la PR).
--
-- Vue public.profiles_self_pii (security_invoker ; colonnes id, email, phone, linked_email, address, onesignal_player_id) :
-- anon et authenticated y ont INSERT, UPDATE, DELETE (relacl anon=arwd, authenticated=arwd). Aucun code applicatif
-- ne l'utilise (seulement citée dans des commentaires SQL et docs). INSERT, UPDATE et DELETE lui sont retirés pour
-- anon et authenticated ; SELECT est conservé.
--
-- Effet sur les flux : les écritures légitimes avec la session membre (profil, inscription, onboarding, lieux,
-- marketplace, PATCH /api/profiles/[id]) ne citent jamais phone → inchangées. Aucun changement de code nécessaire.
-- Limite : une colonne ajoutée plus tard à profiles n'aura pas INSERT/UPDATE pour authenticated tant qu'un GRANT
-- de colonne n'est pas posé (il n'existe plus de droit de table qui s'appliquerait aux nouvelles colonnes).
-- Idempotente.

BEGIN;

DO $g$
DECLARE
  v_cols text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
    INTO v_cols
  FROM pg_attribute a
  WHERE a.attrelid = 'public.profiles'::regclass
    AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname NOT IN ('phone', 'phone_verified', 'phone_linked_at');
  IF v_cols IS NULL THEN
    RAISE EXCEPTION '098: aucune colonne à conserver sur public.profiles';
  END IF;

  REVOKE INSERT, UPDATE ON TABLE public.profiles FROM authenticated;
  EXECUTE format('GRANT INSERT (%s) ON TABLE public.profiles TO authenticated', v_cols);
  EXECUTE format('GRANT UPDATE (%s) ON TABLE public.profiles TO authenticated', v_cols);
END
$g$;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.profiles_self_pii FROM anon, authenticated;

-- Garde-fou : la transaction échoue (rien n'est appliqué) si
--   * authenticated garde INSERT ou UPDATE sur phone, phone_verified ou phone_linked_at ;
--   * authenticated a perdu INSERT ou UPDATE sur une autre colonne de profiles ;
--   * anon ou authenticated garde INSERT, UPDATE ou DELETE sur profiles_self_pii, ou y a perdu SELECT ;
--   * service_role a perdu INSERT ou UPDATE sur profiles.
DO $check$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(format('%s:%s', a.attname, p.p), ', ')
    INTO v_bad
  FROM pg_attribute a CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(p)
  WHERE a.attrelid = 'public.profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname IN ('phone', 'phone_verified', 'phone_linked_at')
    AND has_column_privilege('authenticated', a.attrelid, a.attnum, p.p);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '098: authenticated garde un droit sur le téléphone : %', v_bad;
  END IF;

  SELECT string_agg(format('%s:%s', a.attname, p.p), ', ')
    INTO v_bad
  FROM pg_attribute a CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(p)
  WHERE a.attrelid = 'public.profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname NOT IN ('phone', 'phone_verified', 'phone_linked_at')
    AND NOT has_column_privilege('authenticated', a.attrelid, a.attnum, p.p);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '098: authenticated a perdu INSERT/UPDATE sur : %', v_bad;
  END IF;

  SELECT string_agg(format('%s:%s', r.r, p.p), ', ')
    INTO v_bad
  FROM (VALUES ('anon'), ('authenticated')) r(r)
  CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) p(p)
  WHERE has_table_privilege(r.r, 'public.profiles_self_pii'::regclass, p.p);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '098: droit d''écriture restant sur profiles_self_pii : %', v_bad;
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.profiles_self_pii', 'SELECT') THEN
    RAISE EXCEPTION '098: authenticated a perdu SELECT sur profiles_self_pii';
  END IF;

  IF NOT has_table_privilege('service_role', 'public.profiles', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.profiles', 'UPDATE') THEN
    RAISE EXCEPTION '098: service_role a perdu INSERT ou UPDATE sur profiles';
  END IF;
END
$check$;

COMMIT;
