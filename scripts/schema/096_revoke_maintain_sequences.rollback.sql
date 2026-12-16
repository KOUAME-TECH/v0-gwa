-- 096 ROLLBACK — restaure exactement les droits MAINTAIN, et SELECT/UPDATE sur les séquences, de anon et authenticated
-- relevés en prod (lecture seule) le 16/12/2026, avant 096, ainsi que les privilèges par défaut de postgres dans public.
--   * MAINTAIN → anon ET authenticated : 60 relations (59 tables + vue profiles_self_pii)
--   * MAINTAIN → authenticated seulement : message_hidden, message_reactions, profiles, scg_history, scg_scores
--   * SELECT, UPDATE sur digest_runs_id_seq et pricing_param_audit_id_seq → anon ET authenticated
-- PUBLIC n'avait aucun de ces droits : rien ne lui est rendu. USAGE, SELECT/INSERT/UPDATE/DELETE des tables et les
-- droits retirés par 095 ne sont pas touchés. Les privilèges par défaut de supabase_admin n'ont pas été modifiés.
-- Si une relation ou une séquence a été créée dans public entre le 16/12/2026 et l'application de 096, comparer avec
-- l'instantané du verify avant de lancer ce rollback.
-- Garde de version : MAINTAIN seulement si PostgreSQL >= 17.
-- Idempotent. Rétablit un état moins sûr : à n'utiliser qu'en cas de régression avérée.

BEGIN;

DO $maintain$
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE $g$
GRANT MAINTAIN ON TABLE
  public.admin_logs, public.admin_roles, public.aggregated_offers, public.announcements,
  public.audit_logs, public.buyer_requests, public.cart_items, public.categories,
  public.comment_likes, public.contact_messages, public.conversations, public.cooperative_members,
  public.cooperative_stock, public.cooperatives, public.country_configs, public.course_modules,
  public.course_progress, public.courses, public.custom_orders, public.digest_runs,
  public.disputes, public.escrow_transactions, public.factoring_requests, public.favorites,
  public.feature_flags, public.followers, public.group_conversations, public.group_members,
  public.group_messages, public.invoices, public.messages, public.notifications,
  public.order_audit_log, public.order_items, public.order_status_history, public.orders,
  public.platform_settings, public.post_comments, public.post_likes, public.posts,
  public.pricing_plan_audit, public.pricing_plans, public.pricing_settings, public.pricing_switch_notices,
  public.product_dislikes, public.product_favorites, public.product_likes, public.products,
  public.reports, public.review_likes, public.reviews, public.rfq_requests,
  public.rfq_responses, public.subscription_requests, public.user_places, public.verification_requests,
  public.withdrawal_requests, public.yelly_conversations, public.yelly_messages, public.profiles_self_pii
  TO anon, authenticated$g$;
    EXECUTE 'GRANT MAINTAIN ON TABLE public.message_hidden, public.message_reactions, public.profiles, public.scg_history, public.scg_scores TO authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT MAINTAIN ON TABLES TO anon, authenticated';
  END IF;
END
$maintain$;

GRANT SELECT, UPDATE ON SEQUENCE public.digest_runs_id_seq, public.pricing_param_audit_id_seq TO anon, authenticated;

-- Privilèges par défaut des séquences de postgres dans public (avant 096 : anon=rwU, authenticated=rwU)
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, UPDATE ON SEQUENCES TO anon, authenticated;

COMMIT;
