-- Rename the top self-service plan's display name "Big Companies" -> "Business".
-- Only the label changes; the internal plan key 'ultra_pro' (used by subscriptions, payments
-- and code) is untouched. Single statement, so already atomic.
UPDATE public.subscription_plans
   SET display_name = 'Business'
 WHERE name = 'ultra_pro';
