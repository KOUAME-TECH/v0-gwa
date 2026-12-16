-- 095 ROLLBACK — restaure exactement les droits TRUNCATE, REFERENCES et TRIGGER de anon et authenticated
-- relevés en prod (lecture seule) le 16/12/2026, avant 095, ainsi que les privilèges par défaut de postgres dans public.
--   * TRUNCATE, REFERENCES, TRIGGER → anon ET authenticated : 57 relations (56 tables + vue profiles_self_pii)
--   * TRUNCATE, REFERENCES, TRIGGER → authenticated seulement : message_hidden, message_reactions
--   * REFERENCES, TRIGGER (sans TRUNCATE) → anon ET authenticated : admin_roles, audit_logs, factoring_requests
-- PUBLIC n'avait aucun droit : rien ne lui est rendu. SELECT/INSERT/UPDATE/DELETE/MAINTAIN n'ont pas été touchés par 095.
-- Les privilèges par défaut de supabase_admin n'ont pas été modifiés par 095 : rien à restaurer.
-- Si une table a été créée dans public entre le 16/12/2026 et l'application de 095, comparer avec le relevé
-- (verify, section « instantané ») avant de lancer ce rollback.
-- Idempotent. Rétablit un état moins sûr : à n'utiliser qu'en cas de régression avérée.

BEGIN;

-- 57 relations : anon ET authenticated
GRANT TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.admin_logs, public.aggregated_offers, public.announcements, public.buyer_requests,
  public.cart_items, public.categories, public.comment_likes, public.contact_messages,
  public.conversations, public.cooperative_members, public.cooperative_stock, public.cooperatives,
  public.country_configs, public.course_modules, public.course_progress, public.courses,
  public.custom_orders, public.digest_runs, public.disputes, public.escrow_transactions,
  public.favorites, public.feature_flags, public.followers, public.group_conversations,
  public.group_members, public.group_messages, public.invoices, public.messages,
  public.notifications, public.order_audit_log, public.order_items, public.order_status_history,
  public.orders, public.platform_settings, public.post_comments, public.post_likes,
  public.posts, public.pricing_plan_audit, public.pricing_plans, public.pricing_settings,
  public.pricing_switch_notices, public.product_dislikes, public.product_favorites, public.product_likes,
  public.products, public.profiles_self_pii, public.reports, public.review_likes,
  public.reviews, public.rfq_requests, public.rfq_responses, public.subscription_requests,
  public.user_places, public.verification_requests, public.withdrawal_requests, public.yelly_conversations,
  public.yelly_messages
  TO anon, authenticated;

-- authenticated seulement
GRANT TRUNCATE, REFERENCES, TRIGGER ON TABLE public.message_hidden, public.message_reactions TO authenticated;

-- REFERENCES et TRIGGER seulement (TRUNCATE déjà absent avant 095, retiré par 090)
GRANT REFERENCES, TRIGGER ON TABLE public.admin_roles, public.audit_logs, public.factoring_requests TO anon, authenticated;

-- Privilèges par défaut de postgres dans public (avant 095 : anon=arwdDxtm, authenticated=arwdDxtm)
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated;

COMMIT;
