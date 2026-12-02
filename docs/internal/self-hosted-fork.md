# Self-hosted fork: must-have patches and upstream sync

This repo (`<github-user>/posthog`) tracks `PostHog/posthog` but carries a permanent
set of local patches that make sense for a private, self-hosted instance and
would never be accepted upstream (they remove cloud billing/licensing gates,
change which AI provider is used, and cut outbound calls to PostHog's own
services). This document is the single source of truth for what those patches
are and how they survive an upstream sync.

## Branch layout

`master` is the only branch.
It is `upstream/master` (`PostHog/posthog`) plus the fork patches in the table below, and it is the branch that gets built and deployed.
The images are built by hand from `master` and pushed to Docker Hub as `docker.io/<dockerhub-user>/posthog-selfhost`.
Sync by merging `upstream/master` into `master` (see "Syncing with upstream").
A conflict is resolved once per sync, and the patch table says which behavior to keep.

## Must-have patches

Each entry is mandatory: it must survive every sync with a new
`upstream/master`. When a merge conflict touches one of these files, re-read
the "Why" line before resolving it — the goal is to keep the *behavior*
described, not necessarily the exact diff.

| # | Area | Why | Status |
|---|------|-----|--------|
| 1 | Remove `is_cloud` / billing / license gating (backend + frontend) | Self-hosted instance; every `AvailableFeature` should be unlocked and billing/license checks should not gate functionality. See the restriction table gathered during investigation for the full file list (`posthog/models/organization.py`, `posthog/utils.py`, `posthog/api/project.py`, `ee/billing/billing_manager.py`, `ee/api/billing.py`, `posthog/tasks/sync_billing.py`, `posthog/tasks/usage_report.py`, `ee/api/subscription.py`, `products/tasks/backend/access.py`, `products/legal_documents/backend/logic/__init__.py`, `products/data_warehouse/.../data_warehouse.py`, `products/warehouse_sources/.../row_tracking.py`, `ee/partners/stripe/api/provisioning/*`, `ee/support_sidebar_max/max_search_tool.py`, `frontend/src/types.ts`, `frontend/src/scenes/userLogic.ts`, `frontend/src/lib/logic/featureFlagLogic.ts`). | Applied — `ee/partners/stripe/api/provisioning/*` (Stripe marketplace provisioning) and `ee/support_sidebar_max/max_search_tool.py` (Max support search) still make outbound calls with no self-hosted gate; both are patch #3 (no outbound calls) follow-ups, not feature gates. |
| 2 | PostHog AI → OpenRouter only | All LLM calls from PostHog AI (`ee/hogai/...` and the legacy `ee/support_sidebar_max`) must route through OpenRouter, not directly to Anthropic. | **Satisfied by deploy config, no code diff** — see "PostHog AI provider routing" below. |
| 3 | No outbound calls to PostHog's own services | Nothing in this deployment should call `*.posthog.com`, `*.i.posthog.com`, `posthogstatus.com`, or the license/billing/usage-report endpoints. | Applied — `posthog/settings/base_variables.py` (`OPT_OUT_CAPTURE` hardcoded `True`), `ee/support_sidebar_max/max_search_tool.py` (sitemap fetch skipped; upstream deleted the file on 2026-10-31), `ee/partners/stripe/api/provisioning/{billing,services_catalog}.py` and every remaining outbound method on `ee/billing/billing_manager.py` (gated behind `is_cloud()`), `useAdblockDetection.ts` (probe skipped). `incidentStatusLogic.tsx`'s status-page poll and `region_proxy.py` were already self-hosted-safe. Extended 2026-11-25: `get_billing_read_only` (new upstream; warehouse row tracking and the Signals trial check call it), `open_external_credit_pool`, `record_rated_usage`, `set_organizations_deactivated` and `get_deactivated_organizations` called the billing service with no gate; each now returns early off Cloud. The upstream tests of these methods pin `is_cloud` to true. |
| 4 | Whole-app IP allowlist | The app itself (root, login, dashboard, `/admin`, API — everything not explicitly public) must reject requests from IPs outside a configured allowlist. Only event ingestion (capture, replay, flags, surveys, webhooks, remote-config, objectstorage, livestream) stays open to every IP, since tracked websites' visitors need to reach it from anywhere. | Applied — see "Whole-app IP allowlist" below. |
| 5 | Anthropic token-counting fallback | Max/PostHog AI's context-compaction logic calls Anthropic's `count_tokens` beta endpoint directly on the `ChatAnthropic` model, which OpenRouter's Anthropic-compatible endpoint (patch #2) doesn't implement — it 404s and, uncaught, fails the entire chat turn silently ("unable to respond right now"). | Applied — `ee/hogai/core/agent_modes/compaction_manager.py`. |
| 6 | Max runs on DeepSeek V4 Pro (GA) with thinking disabled | Upstream runs every Max message through extended thinking on `claude-sonnet-4-6`. The agent makes many sequential rounds per answer, and thinking adds seconds to each round. Sonnet is also the dominant cost of a Max turn. | Applied — `ee/hogai/core/agent_modes/executables.py`: `AgentExecutable.THINKING_CONFIG` is `{"type": "disabled"}`, the interleaved-thinking beta is dropped, and the model is `deepseek/deepseek-v4-pro-0813`, the OpenRouter id that its Anthropic-compatible endpoint accepts. The disabled setting must be sent explicitly: DeepSeek reasons by default when the request leaves `thinking` out. The effort setting, the fine-grained-tool-streaming beta, prompt-cache markers, parallel tool calls and a tool-result round trip all work with it. Measured on one real question (the same one each time): this model took 35 s in 6 rounds with no tool errors; `deepseek/deepseek-v4-pro` (the preview) took 58 s in 12 rounds because it sent malformed tool arguments; Sonnet 5.5 took 29 s in 7 rounds. Going back to a Claude model needs `THINKING_CONFIG = None`: Sonnet 5.5 on OpenRouter rejects an explicit `disabled` with a 400 ("Reasoning is mandatory"). `research_agent/executables.py` keeps its own thinking budget and models. |
| 7 | Skip automatic memory-fact extraction | Confirmed via OpenRouter's own logs (Sep 17): a single Max turn fires 6 sequential model calls (title gen, memory collection, 3x root-agent tool-use iterations, plus a taxonomy/query call), one measured at 19.4s alone. `MemoryCollectorNode` makes an unconditional extra `gpt-4.1` call on *every* message to extract facts about the user's product for later recall — a background nice-to-have, not something the user is waiting to see, but a full sequential round trip on every turn regardless. This is a deliberate capability trade: Max stops automatically learning facts about the product from casual conversation. | Applied — `ee/hogai/chat_agent/memory/nodes.py` (`MemoryCollectorNode.arun` returns early after the explicit `/remember` command check, which still works). |
| 8 | Fix 404 on conversation retrieve right after creation | `ConversationViewSet.safely_get_queryset` required `title__isnull=False` for both `list` and `retrieve`. A brand-new conversation has no title until `TitleGeneratorNode` sets it asynchronously after the first LLM call, so the frontend's retrieve-by-id GET right after opening a new chat 404s until the title lands and a retry succeeds — visible as a 404 in the browser Network tab on every new chat. | Applied — `ee/api/conversation.py` (`safely_get_queryset` only applies the title filter for `list`; `retrieve` already has the exact conversation ID and doesn't need it). Verified live: fresh conversation's repeated retrieve GETs all returned 200 through a full real tool-use turn. |
| 9 | AI subscriptions not Cloud-only (frontend) | Upstream added two frontend gates that hide AI-prompt subscriptions unless `preflight.cloud` or debug (`getAiSubscriptionGate` in `products/subscriptions/frontend/components/Subscriptions/utils.tsx` and `aiSubscriptionsAvailable` in `subscriptionsSceneLogic.tsx`). They would undo the backend unlock in patch #1 (`_ai_create_gate_reason`). Still needs the `SUBSCRIPTION_AI_PROMPT` feature flag and the org's AI data processing consent. | Applied 2026-09-19 at the merge of upstream `4b1cbedf39a`. |
| 10 | AI usage is never rate limited | Self-hosted installs were throttled like free Cloud users: 10 chat messages a minute and 100 a day per user, research mode 3 a minute and 10 a day, hands-free voice 60 a day. Only a paying `customer_id` or a Cloud feature flag exempted a user. | Applied 2026-10-04 — `posthog/rate_limit.py` (`_AIThrottleBase.allow_request` returns `True` when not on Cloud, which covers chat, research, hands-free and the Max tools endpoint). |
| 11 | No Cloud-only blocks on AI features | `AI features are only available in PostHog Cloud` stopped the session replay AI client and the Temporal LLM endpoint on self-hosted. The calls still need `OPENAI_API_KEY` or a configured gateway. | Applied 2026-10-04 — `posthog/session_recordings/openai_client.py`, `posthog/temporal/ai_observability/llm_endpoint.py`. The upstream tests that assert the Cloud-only error now fail; the fork does not run them. |
| 12 | Replay vision is uncapped when billing never synced | Without billing data, an organization got the free-tier fallback credit cap (`REPLAY_VISION_MONTHLY_CREDIT_QUOTA`). | Applied 2026-10-04 — `products/replay_vision/backend/quota.py` (`credit_limit` is `None` when not on Cloud). Moved 2026-11-21 to `_org_allowance`, where upstream now gives an org with no billing sync zero credits: off Cloud it gets an unlimited allowance instead. |
| 13 | The hobby installer sends no telemetry | `bin/deploy-hobby` and the Go installer sent `magic_curl_install_start` and `magic_curl_install_complete`, including the install domain, to PostHog ingestion. The hobby compose file also defaulted `OPT_OUT_CAPTURE` to false. | Applied 2026-10-04 — `bin/deploy-hobby` (both calls removed), `bin/hobby-installer/core/telemetry.go` (no client, send is a no-op), `docker-compose.hobby.yml` (`OPT_OUT_CAPTURE` defaults to `true`). |
| 10 | OIDC reads identity claims from the ID token | PostHog's OIDC backend took `email` and `email_verified` only from the provider's userinfo response. ADFS serves `sub` alone from userinfo and carries every other claim in the ID token, and it never sends `email_verified` at all, so every ADFS login failed with "OIDC requires a verified email address from the identity provider". A relying party also picks its own outgoing claim type per attribute, so the same value arrives as an OIDC short name, a SAML claim-type URI, or a hand-typed label. | Applied — `posthog/api/oidc.py`. Claims resolve from userinfo first and the ID token second, across a candidate list per canonical name (`CLAIM_CANDIDATES`). An absent `email_verified` is accepted because it is OPTIONAL in OIDC Core; an explicit false still rejects. `upn` backs `email`, and `unique_name` is reformatted into a display name so a signup is not refused for an empty name. Verified against a real ADFS token on 2026-09-20. |
| 11 | Close public organization creation | `SignupViewset` and `SocialSignupViewset` are the only paths that create an authenticated user without an invite or an identity provider, and this instance answers on the public internet. Patch #1 had made `get_can_create_org` return `True` unconditionally while removing license gating, which left registration open to anyone who reached the login page. | Applied — `posthog/settings/web.py` (`ORG_CREATION_ENABLED`, default false) and `posthog/utils.py` (`get_can_create_org`). Staff keep the ability, so an administrator is never locked out. Members join through the identity provider or an invite. |
| 14 | Jev through OpenRouter, not TypeSafe | The System One features (the HogQL `jev()` and `decide()` functions, the signals judge, the replay vision rerank) need a System One server. TypeSafe's API is unreliable from this deployment: requests over about 2 KB stall. OpenRouter lists Jev only as the chat model `typesafe/jev-router`, which routes to general LLMs and offers no `/v1/systemone` route. | Applied — `posthog/llm/system_one_client.py` (`ChatCompletionsSystemOneClient`) and `posthog/hogql/transforms/prompt_jev.py`. Where `OPENAI_BASE_URL` points at OpenRouter and a key is set, the client sends the questions to the chat model with a strict JSON schema and builds System One answers from the returned probabilities. Choice and score answers are normalized to sum to 1, and a score is the expected index. The gateway still wins when configured, and OpenRouter wins over a TypeSafe key. These are chat-model estimates, not calibrated System One probabilities, so thresholds tuned against Jev can behave differently. Leave `TYPESAFE_API_KEY` empty. `OPENROUTER_HOST` (default `openrouter.ai`) names the host the client accepts, so an OpenRouter-compatible mirror works when both `OPENAI_BASE_URL` and `OPENROUTER_HOST` point at it. |
| 15 | No Cloud billing banner on warehouse sources | The new-source and source-list pages told self-hosted users they get 7 free days and a 100M-row cap. The backend never enforced a row limit on self-hosted (`will_hit_billing_limit` returns `False` off Cloud), so the text was only misleading. | Applied — `products/data_warehouse/frontend/shared/components/FreeHistoricalSyncsBanner.tsx` renders nothing unless `preflight.cloud` is true. Needs a frontend rebuild to take effect. |
| 16 | Today report Jev calls are not rate limited | Upstream added `JevBurstThrottle` (60 a minute) and `JevSustainedThrottle` (1,500 a day) per user on the Today briefing, candidates and excerpt endpoints. They are AI usage limits, so patch #10 applies. | Applied 2026-10-07 — `products/today/backend/presentation/views.py` (`_JevThrottleBase.allow_request` returns `True` when not on Cloud). The generic `BurstRateThrottle` and `SustainedRateThrottle` on the same endpoints stay. |
| 17 | Model-call throttles do not fire off Cloud | Patch #10 covered only the PostHog AI throttles. Other endpoints that call a model kept their own per-user or per-team caps: the LLM proxy (20 a day, BYOK 2,000 a day), LLM analytics translation and summaries (500 a day each), the custom-source AI builder (50 a day per team), AI alert simulation (200 a day per team) and the growth AI enrichment run. | Applied 2026-10-15 — `posthog/rate_limit.py` (`UnlimitedOffCloudThrottle`, mixed into each of those throttle classes) and `products/growth/backend/api/ai_enrichment.py`. Throttles that protect ClickHouse or the API, not a model, stay: LLM analytics text representation and backfill, personal spend, replay vision search, export and query throttles. The upstream tests that assert a 429 from these throttles now pin `is_cloud` to true. Extended 2026-12-02 with `TicketAiRerunBurstThrottle` and `TicketAiRerunSustainedThrottle` (re-running AI on a support ticket), and with the new shared base of the LLM analytics translation throttles (`_TranslationMemberRateThrottle`). |
| 18 | No cap on AI-detector alerts | A project could enable at most 5 alerts on the AI (`llm`) detector, unless the `alerts-llm-detector` flag payload raised it. | Applied 2026-10-15 — `products/alerts/backend/llm_detector_limits.py` (`admit_llm_alert_write` skips the cap when not on Cloud). The rollout flag and the AI data processing consent still apply. |
| 19 | Automatic follow-up code reviews have no per-PR budget | Upstream added a token bucket that skips the third automatic follow-up review on a PR within about 30 minutes. | Applied 2026-10-15 — `products/review_hog/backend/reviewer/push_gate.py` (`apply_throttle` returns the decision unchanged when not on Cloud). The other push gate rules (draft, merge-only, ReviewHog-only commits) stay, because they skip reviews with nothing new to read. |
| 20 | No cap on Business knowledge libraries | Upstream added a cap of 100 libraries per project. At the cap, creating a library failed and learned documents stayed unfiled. | Applied 2026-10-15 — `products/business_knowledge/backend/libraries.py` (`create_library` and `ensure_default_library` check the cap only on Cloud). The caps on sources per project (500 and 10,000) stay, as decided before. |
| 21 | Workflow agent tasks have no default daily cap | A workflow could create at most 100 agent tasks a day, and a project 500, unless the project raised the cap in its settings (up to 5 times the default). These are agent runs that call a model. | Applied 2026-10-15 — `products/tasks/backend/logic/services/workflow_tasks.py` (off Cloud, an unset cap means no cap). A cap the project sets in its settings still applies, so 0 still pauses task creation. The in-flight cap per workflow stays, because it bounds concurrent sandboxes. The upstream test that asserts the default cap now pins `is_cloud` to true. |
| 22 | LLM analytics OpenRouter calls go to `OPENROUTER_HOST` | The LLM analytics OpenRouter provider (playground, evaluations, key check, model list and catalogue) called `openrouter.ai` directly, so it skipped the OpenRouter proxy that the rest of the AI features use. | Applied 2026-10-15 — `products/ai_observability/backend/llm/providers/openrouter.py` (the base URLs are built from `OPENROUTER_HOST`, which defaults to `openrouter.ai`). The proxy must serve OpenRouter's `/api/v1` and `/api/alpha` paths. |
| 23 | Replay Vision workflow scans have no default daily cap | Upstream added a Replay Vision step to workflows. A workflow could request at most 100 scans a day, and a project 500, unless the project raised the cap in its settings (up to 5 times the default). Each scan calls a model. | Applied 2026-10-18 — `products/workflows/backend/presentation/views/workflow_vision_requests.py` (off Cloud, an unset cap means no cap), `products/replay_vision/backend/observation_requests.py` and `products/replay_vision/backend/facade/api.py` (a cap of `None` is not checked). A cap the project sets in its settings still applies. The upstream view tests pin `is_cloud` to true. |
| 24 | No cap on active AI summaries | An organization could keep at most 20 subscriptions with an AI summary turned on (40 on a paid plan, 200 on enterprise). The cap came from `ee/api/subscription.py`, which upstream moved to `products/subscriptions/backend/presentation/views.py` in this sync. Earlier syncs missed it. | Applied 2026-10-18 — `products/subscriptions/backend/presentation/views.py` (`_validate_summary_enabled_org_limit` returns early and `summary_quota` reports no limit when not on Cloud). Moved 2026-10-25 to `products/subscriptions/backend/logic/summary_quota.py` (`validate_summary_enabled_org_limit` and `summary_quota`), where upstream moved the logic. The AI credit quota check stays, because only Cloud billing fills it. `TestSubscriptionTemporal` pins `is_cloud` to true. |
| 25 | Signals report agent runs are not throttled or capped per report | Starting an agent task from an inbox report was limited to 10 an hour and 30 a day per user, and the new report action run endpoint got the same limits. A report could also have at most 3 AI discussion tasks. These are agent runs that call a model. Earlier syncs missed the task create throttles and the discussion cap. | Applied 2026-10-20 — `products/tasks/backend/presentation/views/api.py` (`SignalReportTaskCreateBurstThrottle` and `SignalReportTaskCreateSustainedThrottle`), `products/signals/backend/throttles.py` (`ReportTaskActionRunBurstThrottle` and `ReportTaskActionRunSustainedThrottle`), all on the `UnlimitedOffCloudThrottle` base, and `products/signals/backend/task_run_artefacts.py` (`enforce_report_task_cap` returns before the discussion count when not on Cloud). The one-live-implementation rule and the one-pull-request-run guard stay, because they stop two agents from pushing to one branch. The sandbox warm throttles stay, because they bound sandbox starts, not model calls. The upstream tests that assert the throttle and the discussion cap pin `is_cloud` to true. |
| 26 | Context selection is not rate limited | Upstream added prompt context selection for PostHog AI and Slack. It asks a System One model (Jev) which skills, metrics and documents fit the request, limited to 30 a minute and 300 an hour per project. | Applied 2026-10-20 — `posthog/rate_limit.py` (`ContextSelectionBurstThrottle` and `ContextSelectionSustainedThrottle` on the `UnlimitedOffCloudThrottle` base). The per-process request and source concurrency bounds in `products/context_layer/backend/selection.py` stay, because they bound worker load. `TestSelectionThrottleAPI` pins `is_cloud` to true. |
| 27 | No cap on LLM analytics datasets | A project could have at most 20 datasets, unless a PostHog feature flag payload raised it. | Applied 2026-10-20 — `products/ai_observability/backend/dataset_service.py` (`create_dataset` checks the count only on Cloud). The item and version caps per dataset stay, because they size the dataset export file. The two upstream dataset limit tests pin `is_cloud` to true. |
| 28 | Marketing conversion recommendations are not throttled | Upstream added AI conversion goal recommendations to marketing analytics setup. A scan asks a Claude model through the AI gateway. It was limited to 5 scans an hour per user, and a completed scan could not be rerun for an hour. | Applied 2026-10-25 — `products/marketing_analytics/backend/api.py` (`ConversionRecommendationThrottle` on the `UnlimitedOffCloudThrottle` base) and `products/marketing_analytics/backend/services/conversion_recommendations.py` (the rescan cooldown applies only on Cloud). A scan that is still running is still reused. `TestConversionRecommendations` pins `is_cloud` to true. |
| 29 | No cap on logs alerts per team | A project could have at most 20 logs alerts, unless its team id was in a PostHog-side environment list. Upstream moved the cap to `products/logs/backend/alert_creation.py` in this sync. It was in `alerts_api.py` before, and earlier syncs missed it. | Applied 2026-10-25 — `products/logs/backend/alert_creation.py` (`claim_alert_slot` skips the count when not on Cloud, and still takes the advisory lock). The two upstream cap tests in `test_alerts_api.py` pin `is_cloud` to true. |
| 30 | No cap on Replay Vision alerts | A project could have at most 20 Replay Vision alerts, and each alert at most 5 destinations. Earlier syncs missed both caps. | Applied 2026-10-25 — `products/replay_vision/backend/api/vision_alerts.py` (both counts are checked only on Cloud). `test_alert_cap_enforced` pins `is_cloud` to true. |
| 31 | Insight explanations are not throttled | Upstream added AI explanations of insights. A user could ask for at most 120 a minute and 5,000 a day. Each one calls a model. | Applied 2026-10-31 — `posthog/rate_limit.py` (`InsightExplainBurstThrottle` and `InsightExplainDailyThrottle` on the `UnlimitedOffCloudThrottle` base). The AI data processing consent still applies. Retired 2026-11-12: upstream removed the insight explain endpoint, so both throttles and their checks are gone. |
| 32 | No daily cap on Replay Vision theme names | Upstream added search themes to Replay Vision. A model names each theme, at most 100 a day per project. | Applied 2026-10-31 — `products/replay_vision/backend/watch_themes.py` (`_reserve_naming_budget` always grants a naming when not on Cloud, and still counts it, so a refund stays balanced). Upstream renamed the module to `products/replay_vision/backend/highlight_themes.py` on 2026-12-02; the patch moved with it. |
| 33 | No cap on open Business knowledge playground answers | A person could have at most 3 playground answers running at once. Each answer is an agent run that calls a model. | Applied 2026-10-31 — `products/business_knowledge/backend/playground.py` (`ask_playground_chat` checks the cap only on Cloud). One open answer per chat still applies, because a chat resumes one sandbox. `test_one_open_answer_per_chat_while_other_chats_run` pins `is_cloud` to true. |
| 34 | No cap on personal API keys | A user could hold at most 10 personal API keys, or more only when Cloud billing granted a higher `personal_api_keys` limit. Earlier syncs missed the fixed cap of 10. | Applied 2026-10-31 — `posthog/models/personal_api_key.py` (`max_personal_api_keys_for_user` returns `2**31 - 1` when not on Cloud). The two upstream limit tests in `test_personal_api_keys.py` pin `is_cloud` to true. |
| 35 | Cloud-only scenes are not hidden | Upstream added a `cloudOnly` scene flag. On a self-hosted instance the scene router redirects every scene with the flag, which today means the four Replay Vision scenes. The backend patches already uncap Replay Vision, so the redirect hid a feature that works. | Applied 2026-11-12 — `frontend/src/scenes/sceneLogic.tsx` (`isCloudOnlySceneOnSelfHosted` returns `false`). Needs a frontend rebuild, which the image build does. Replay Vision still needs a configured AI gateway (see the 2026-10-31 entry). Retired 2026-11-18: reverted to upstream. The Replay Vision API refuses every request on a self-hosted install (`ReplayVisionCloudOnly`), and a scan needs the AI gateway and the recording rasterizer worker, which this deployment does not run. Showing the scenes only led to refused requests. |
| 36 | AEO prompt suggestions and the LLM judge test are not throttled | Upstream added a throttle on AEO prompt suggestions (5 a minute and 30 an hour per team; each request queues up to four model calls) and on testing an evaluation judge on a sample (10 a minute per user and 30 a minute per team; each call runs up to three judge calls). | Applied 2026-11-12 — `posthog/rate_limit.py` (`AEOPromptSuggestionsBurstRateThrottle`, `AEOPromptSuggestionsSustainedRateThrottle`, `AIObservabilityEvaluationJudgeTestThrottle` and `AIObservabilityEvaluationJudgeTestTeamThrottle` on the `UnlimitedOffCloudThrottle` base; the AEO classes moved below that base class). Extended 2026-11-18 with the AEO keyword suggestions throttles (5 a minute and 30 an hour per team) and the AEO setup throttles (3 a minute and 10 an hour per team), which upstream added for the same kind of model job. |
| 37 | No caps on retained dataset versions, clustering jobs and issue tag rules | A project could keep at most 25,000 retained LLM analytics dataset item versions (new upstream), have at most 10 AI clustering jobs (older; earlier syncs missed it), and have at most 100 error tracking issue tag rules (new upstream). | Applied 2026-11-21 — `products/ai_observability/backend/dataset_service.py`, `products/ai_observability/backend/api/clustering_job.py` and `products/error_tracking/backend/logic/issue_tags/rules.py` (each count is checked only on Cloud; the advisory locks stay). The upstream tests that assert these caps pin `is_cloud` to true. |
| 38 | Identity provider logins work without email | Upstream (#136687, 2026-11-19) holds the first login through an identity provider (OIDC or SAML) until the user enters a code mailed to the account's address, and refuses the login when the instance cannot send mail. This instance has no email configured, so every ADFS user was refused with "We couldn't send a verification email" after the 2026-11-21 deploy. | Applied 2026-11-24 — `posthog/api/authentication.py` (`social_require_idp_email_verification` returns before the emailed proof when not on Cloud and `is_email_available` is false) and `posthog/api/signup.py` (the identity provider signup check refuses for missing email only on Cloud). Once email is configured, the emailed proof applies again. `clear_unverified_local_credentials` is not called on the skip, so accounts keep their passwords as before 2026-11-19. The IdP test classes in `ee/api/test/test_authentication.py` pin `is_cloud` to true in `setUp`. |
| 39 | No caps on platform alerts and error tracking alerts | The alerts platform refused a new alert once a project had a source's `max_per_team` (20 metrics, 20 tracing and 20 warehouse sync alerts, and 50 for the error tracking platform alerts that upstream added in this sync). The older error tracking alerts had a cap of 50 per project. Earlier syncs missed all but the new one. | Applied 2026-11-24 — `products/alerts_platform/backend/logic/platform_writes.py` (the source cap is checked only on Cloud; the cap lock and each source's own admission stay) and `products/error_tracking/backend/logic/alerts.py` (the count is checked only on Cloud; the advisory lock stays). The two upstream cap tests pin `is_cloud` to true. Not changed: `posthog/resource_limits`, whose `check_count_limit` only records an event and never blocks; its one enforced value, AI summaries per organization, is row 24. |
| 40 | Autoresearch training is not capped | A project could start at most 3 sandbox training runs a day, keep at most 3 live pipelines, and spend at most 100 US dollars a month on training, unless a PostHog-side flag payload raised them. Self-hosted has no such payload, so the code constants always applied. | Applied 2026-11-25 — `products/autoresearch/backend/limits.py` (`limits_for_team` sets these three to no limit when not on Cloud and no payload is served; a served payload still applies). The bound of 10 iterations per run stays, because it keeps one run from looping without end. `products/autoresearch/backend/conftest.py` pins `is_cloud` to true for the product's tests, and the self-hosted case of the defaults test expects no limit. |

### Anthropic token-counting fallback (patch #5)

Found by actually testing Max in a real browser (`browser_batch`/Chrome extension) after
patches for the task-queue and personhog regressions above still left it responding with
"I'm unable to respond right now." The real error, from `root-temporal-django-worker-1`:

```
NotFoundError: Error code: 404 - {'error': {'message': 'Not Found', 'code': 404}}
  ee/hogai/core/agent_modes/compaction_manager.py: AnthropicConversationCompactionManager._get_token_count
  -> langchain_anthropic ChatAnthropic.get_num_tokens_from_messages
  -> anthropic.resources.beta.messages.messages.count_tokens
```

`get_num_tokens_from_messages` calls Anthropic's `/v1/messages/count_tokens` beta endpoint to
size the conversation window before deciding whether to compact it. OpenRouter's
Anthropic-Messages-API compatibility (patch #2) covers the main `/v1/messages` chat
completion endpoint but not this separate beta endpoint — it 404s, and the exception wasn't
caught anywhere in the call chain, so the whole chat-agent Temporal activity failed on every
single turn, network-layer-deep in a codepath with no self-hosted-specific handling.

Fixed by wrapping the real API call in `_get_token_count` with `except anthropic.APIStatusError`
(broad enough to catch any bad HTTP status from this specific call, not just 404) and falling
back to the same character-count-based estimate (`APPROXIMATE_TOKEN_LENGTH = 4` chars/token)
this class already uses for short conversations. Token counting becomes approximate instead of
exact — it only affects *when* compaction triggers, not the correctness of any actual response.

### Whole-app IP allowlist (patch #4)

Enforced at the Caddy edge (`docker-compose.base.yml`'s `CADDYFILE` template), not in Django,
because there's no CDN in front of this deployment — Caddy sees the real client TCP source IP
directly, with no `X-Forwarded-For` spoofing risk, and a rejected request never reaches a
Django worker.

**Scope correction (2026-09-17):** the first version of this patch only restricted `/admin*`
(Django's low-level admin panel) and `/temporal-ui/*`, leaving the actual PostHog app — login,
dashboard, everything a normal user or attacker would hit — open to the whole internet. That
was a misreading of the original ask, caught only after deploying and testing: the operator
could still reach the login page from any IP. Fixed by restricting the Caddyfile's final
catch-all `handle {}` (which serves `web:8000`, i.e. the entire app) behind the same
`not remote_ip 127.0.0.1 ::1 ${ADMIN_ALLOWED_IPS:-}` check, via a new `@app-restricted`
matcher placed immediately before it. Because Caddy's `handle` blocks are mutually exclusive
and evaluated in file order, this only ever fires for requests that didn't already match one
of the explicit public matchers above it (`@capture`, `@replay-capture`, `@capture-ai`,
`@capture-logs`, `@flags`, `@surveys`, `@remote-config`, `@webhooks`, `@objectstorage`,
`@livestream`) — so the ingestion/public surface is unaffected. The separate `@temporal-ui`/
`@temporal-ui-restricted` pair still handles the Temporal UI route on its own; the old
`@admin-restricted` matcher (redundant now that the catch-all covers `/admin` too) was removed.

Localhost is always allowed (so local dev/in-container debugging never locks out); every other
caller needs its IP/CIDR listed in `ADMIN_ALLOWED_IPS` in `.env` (space-separated, e.g.
`ADMIN_ALLOWED_IPS=<your-ip>`). Updating the allowlist is an `.env` edit + a proxy
container restart — no rebuild, no code change.

Validated directly against a real `caddy` binary (both syntax — `caddy validate` — and
behavior): a loopback request to `/` and to `/admin/` both pass through (200), and — in the
first version of this patch — a non-loopback request (including one with a forged
`X-Forwarded-For: <your-ip>` header) got `403` while `/e/` stayed unaffected. The
corrected version's non-loopback deny path was not re-verified against a real external IP in
this sandbox (no route to the test container's bridge IP); confirm it live post-deploy by
hitting `/` from a genuinely different network than the allowlisted one.

**`/temporal-ui/*` also needed `docker-compose.hobby.yml` changes**: `temporal` (port 7233,
raw gRPC) and `temporal-ui` (port 8081) were previously published to `0.0.0.0` — reachable
from the entire internet with zero authentication. This was discovered live on the deploy
host during this work, unrelated to the original ask, and is now fixed: both host port
publishes are removed (internal services already reach `temporal:7233` over the compose
network; `temporal-ui` is now only reachable through Caddy's IP-allowlisted `/temporal-ui/*`
route, proxied with `uri strip_prefix /temporal-ui`). CLI access to Temporal (`tctl` etc.) is
still available via `docker compose exec temporal-admin-tools`.

**Not verified**: whether Temporal UI's static assets/routing tolerate being mounted under a
`/temporal-ui` path prefix rather than at root — check this after deploying, since some SPAs
hardcode root-relative asset paths. If it doesn't render correctly, look for a Temporal UI
env var to set its public/base path (`TEMPORAL_UI_PUBLIC_PATH` or similar) rather than
reworking the Caddy route.

**Not covered by this patch**: `/root/docker-compose.override.yml` on the deploy host already
had `extra_hosts` entries pointing `billing.posthog.com`, `us.i.posthog.com`, and
`app.posthog.com` at `127.0.0.1` (DNS-level blocking, belt-and-suspenders on top of patch #3's
`is_cloud()` gates) plus `OPT_OUT_CAPTURE: "true"` — predates this work and isn't tracked in
this repo since it's a server-local override file, not a git-tracked compose file. Worth
migrating into a tracked file if this deployment is ever rebuilt from scratch.

### PostHog AI provider routing (patch #2)

Every Anthropic client in this codebase (`ee/hogai/llm.py`'s `MaxChatAnthropic`, via
`langchain_anthropic.ChatAnthropic`, and the legacy `ee/support_sidebar_max/views.py`'s
raw `anthropic.Anthropic(...)`) is constructed **without** an explicit `base_url`, so
both defer to the standard Anthropic SDK env vars. That means routing through
OpenRouter instead of Anthropic directly needs **no code change** — only the deploy
environment has to set:

```
ANTHROPIC_BASE_URL=https://openrouter.ai/api
ANTHROPIC_API_KEY=<an OpenRouter API key>
```

OpenRouter exposes an Anthropic-Messages-API-compatible endpoint at
`/api/v1/messages` (its "Anthropic Skin"), and bare Anthropic model IDs already
hardcoded in this repo (e.g. `claude-sonnet-4-6`) resolve correctly through it —
verified live against the deploy host on 2026-09-16, `claude-sonnet-4-6` returned
a 200 with `"model":"anthropic/claude-sonnet-4.6"` and normal usage/cost fields,
tool use and extended thinking (`betas`/`thinking` params) pass through as
Anthropic-format fields since it's the same wire protocol.

**This is config, not code, so it is invisible to `git diff`/merges and to
anyone reading only the source.** If `.env` is ever regenerated (e.g. by
`hobby-installer`, or restoring a `.env.bak-*` that predates this) without
`ANTHROPIC_BASE_URL` set, PostHog AI silently falls back to calling
`api.anthropic.com` directly with whatever key is in `ANTHROPIC_API_KEY`. There
is no code guard against this — check `ANTHROPIC_BASE_URL` after any `.env`
change or reinstall.

**Also config, not code — the Temporal task queue Max runs on.** Max/PostHog AI chats
execute as Temporal workflows on `max-ai-task-queue`, not the image's default
`general-purpose-task-queue`. The pre-merge `docker-compose.yml` on the deploy host had
`temporal-django-worker` running `./bin/temporal-django-worker --task-queue max-ai-task-queue`
directly; the post-merge `docker-compose.hobby.yml` changed the command to
`/compose/temporal-django-worker`, a trivial wrapper (`./bin/temporal-django-worker`, no
flags) that silently falls back to the default queue — so the worker starts fine, looks
healthy, but never picks up Max's workflow tasks and the AI simply never responds. No error,
no crash, just silence. Fixed via a `command:` override on `temporal-django-worker` in
`/root/docker-compose.override.yml` (same untracked-file caveat as above — this needs
re-adding if the deployment is ever rebuilt from scratch). Confirmed via
`docker logs root-temporal-django-worker-1 | grep task_queue` showing
`"task_queue": "max-ai-task-queue"` after the fix.

**A second, related gap in the same merge**: fixing the task queue got Max as far as
responding with "I'm unable to respond right now" instead of pure silence — progress, but
still broken. The actual failure: `RuntimeError: personhog client not configured` in
`posthog.personhog_client.client.personhog_call`, thrown from Max's `chat-agent` workflow
activity when it looks up group types for the project. `web` and `worker` both set
`PERSONHOG_ADDR: personhog-router:50052` and `PERSONHOG_ENABLED: 'true'` in
`docker-compose.hobby.yml`; `temporal-django-worker`'s service definition in the same file
never did — this looks like an upstream gap in the hobby compose file itself (affects any
hobby deployment running Max, not something specific to this fork), exposed only because
patch 1's task-queue fix let the workflow actually reach the personhog call. Fixed by adding
both vars to `temporal-django-worker`'s `environment:` block in
`docker-compose.override.yml`, alongside the task-queue `command:` override above.

Update this table (add rows, change "Status", link the commit) every time a
must-have patch is added, changed, or removed. Never delete a row silently —
if a patch is retired, say why.

## Deploy checklist

Everything above is committed to `master` but is **not live** until the branch is
built into an image and deployed. Before deploying:

1. Set `ADMIN_ALLOWED_IPS` in `/root/.env` (space-separated IPs/CIDRs, e.g.
   `ADMIN_ALLOWED_IPS=<your-ip>`). Without it, only `127.0.0.1`/`::1` can reach
   `/admin*` and `/temporal-ui/*` — safe-by-default, but you'll lock yourself out too.

After deploying, verify in this order:

1. **Admin allowlist actually sees the real client IP.** This host runs Docker's
   userland-proxy (`docker-proxy`, confirmed running for ports 80/443/8081/7233 via
   `docker info` → `EnableUserlandProxy: true`), which is a userspace TCP relay — in
   principle it could present a NAT'd address to Caddy instead of the true client IP,
   which would silently break the whole allowlist (either locking everyone out, or —
   worse — letting everyone through). This was **not directly tested against the new
   code** before deploy; the only evidence it works is circumstantial (the existing
   `TRUST_ALL_PROXIES=true` on `web`/`capture` only makes sense if Caddy already sees
   real client IPs today). Test explicitly:
   - From your allowlisted IP: `curl -o /dev/null -w '%{http_code}\n' https://<domain>/admin/` → expect `200`/`302` (not `403`).
   - From a different network (phone on cellular, not wifi/VPN sharing the allowlisted IP): same request → expect `403`.
   - If the second check is *not* `403`, `remote_ip` is seeing a NAT'd address, not the real client — the allowlist is not enforcing anything, and needs a different approach (e.g. Caddy's `trusted_proxies`/`client_ip` with the docker-proxy's known address explicitly distrusted, or disabling `userland-proxy` in `/etc/docker/daemon.json` and using pure iptables DNAT).
2. **`/temporal-ui/*` renders correctly.** From an allowlisted IP, open `https://<domain>/temporal-ui/` — check the UI loads and its static assets/API calls resolve under the `/temporal-ui` prefix (see the "Not verified" note above; it may need a Temporal UI base-path env var if it doesn't).
3. **A billing-gated feature shows unlocked** — e.g. open an organization settings page that used to show an upgrade prompt and confirm it doesn't anymore.
4. **No outbound-call errors in logs** — `docker compose logs web worker | grep -i "billing.posthog.com\|us.i.posthog.com\|license.posthog.com"` should show nothing new (the existing `extra_hosts` DNS block would surface as connection-refused errors if something still tries).
5. Optional, not urgent: run `python manage.py sync_available_features` to instantly refresh `available_product_features` for organizations created before this patch, rather than waiting for the hourly Celery Beat task (`sync_all_organization_available_product_features`, confirmed running via `worker-beat`) to do it.

## Known operational gap: capture's restart policy (found 2026-09-17)

`capture` (and several other Rust services) run an internal lifecycle monitor that
self-terminates — **exit code 0, a clean shutdown** — when a dependency stalls (Kafka,
Redis). Under this host's recurring memory pressure, `capture` and `replay-capture` both
self-terminated and stayed down for **21+ minutes with zero events ingested**, discovered
only by manually auditing container status. The reason it went unnoticed: their inherited
restart policy is `on-failure`, which only restarts on a *nonzero* exit — a clean
self-shutdown never triggers it.

Fixed via `docker-compose.override.yml` (untracked, server-only — same caveat as the other
override-based fixes above): `restart: always` on `capture`, `replay-capture`,
`capture-logs`, `cymbal`, `cymbal-resolution`, and `property-defs-rs` — the Rust services
most likely to share this lifecycle-monitor pattern.

**Update (2026-09-17, after the RAM upgrade below): the same gap hit a Node service too.**
The VM was resized from 15GB/8vCPU to 32GB/16vCPU (see below), which required a reboot.
`ingestion-sessionreplay` came back up racing Redis's own startup, hit `EAI_AGAIN` resolving
`redis7`, self-terminated cleanly (exit 0) same as `capture` did, and sat dead post-reboot for
the same `on-failure` reason. Extended `restart: always` to `ingestion-general`,
`ingestion-sessionreplay`, `ingestion-error-tracking`, `ingestion-logs`, and
`ingestion-traces` too — this class of bug isn't Rust-specific, it's "anything that treats a
dependency hiccup as fatal instead of retrying," which turns out to be most of the ingestion
fleet. `capture-logs`'s sibling services in that same family were already covered above.

**This is a symptom, not the disease.** The `capture`/`replay-capture` incident's root cause
was VM memory pressure; the `ingestion-sessionreplay` incident's root cause was reboot-time
service ordering (a one-time event, not recurring pressure) — different triggers, identical
failure mode (clean self-exit + `on-failure` never catches it). `restart: always` makes both
kinds of outage self-heal in seconds instead of requiring a human to notice, but it doesn't
stop the underlying stall/race from happening. Worth adding actual monitoring/alerting on
container restart counts if this keeps recurring, rather than relying on someone periodically
running `docker ps -a` by hand.

## VM resized: 15GB/8vCPU → 32GB/16vCPU (2026-09-17)

The RAM/CPU pressure documented throughout this file (swap thrashing during builds, the
AI-latency investigation, and both restart-policy incidents above) was real and load-bearing
enough that the operator resized the underlying VM. Confirmed post-resize:
`free -h` → 31Gi total, 15Gi available, **0B swap in use** (down from routinely
4-6GB of swap in active use on the old 15GB box). `nproc` → 16 (was 8).

This doesn't remove any of the fixes above — the restart-policy hardening and the
thinking-budget reduction are still correct and worth keeping regardless of how much
headroom the host has. It does mean the *frequency* of memory-pressure-triggered incidents
(like the `capture` self-shutdown) should drop sharply. If `capture`/`replay-capture`/etc.
still self-terminate regularly on the resized box, the cause has shifted from "not enough
RAM" to something else (a real memory leak, an actual Kafka/Redis problem, or undersized
per-service resource limits) and is worth investigating fresh rather than assuming it's the
same capacity issue.

That expectation did not hold for long: see "Memory stall and the limits that followed" below.

## Memory stall and the limits that followed (2026-10-03)

### What happened

The host ran out of RAM with its 8 GB swap file full.
The load average read about 800 while the CPU sat idle: about 690 threads were blocked on disk, and iowait was 95%.
The site did not answer.
Redpanda stopped answering, `capture` logged `AllBrokersDown`, shut itself down, and Docker restarted it only after the host recovered.
The kernel killed nothing, because swap existed, so the host crawled instead of crashing.

Nothing bounded memory:

- 14 web workers took about 15 GB.
- ClickHouse was allowed 90% of host RAM (`max_server_memory_usage_to_ram_ratio` 0.9, about 28 GB).
- The Celery `worker` ran 5 processes at about 1 GB each.
- Redpanda, Elasticsearch, Postgres and the Node services took about 8 GB together.

The trigger is unknown.
The likely cause is a burst of heavy ClickHouse queries, but this is not confirmed.

### Recovery

1. Stop `web` first. It is the largest container and restarts cleanly. It freed about 14 GB at once and swap began to drain.
2. Set the limits below in the server-only `docker-compose.override.yml`.
3. Start `web` again. It needs 6 to 10 minutes.

### Limits now in force

| Area | Setting |
|---|---|
| `web` container | `mem_limit: 12g` |
| `worker` container | `mem_limit: 6g` |
| ClickHouse container | `mem_limit: 9g` (ClickHouse sizes its own cap from the cgroup limit) |
| ClickHouse per query | `max_memory_usage` 4 GB, in a `users.d` file mounted from the override |
| Web workers | `GRANIAN_WORKERS=8`, `GRANIAN_WORKERS_MAX_RSS=2048`, `GRANIAN_WORKERS_LIFETIME=43200` |
| Celery | `WEB_CONCURRENCY=2`, `CELERY_MAX_MEMORY_PER_CHILD=1500000` (KiB) |
| Protected from the OOM killer | `oom_score_adj: -500` on `kafka`, `db`, `capture`, `replay-capture` |
| `earlyoom` | Installed. It sends SIGTERM when available RAM is at or below 5% and free swap at or below 15%, and SIGKILL at 2.5% and 7.5%. It avoids sshd, dockerd, containerd and systemd. |

After the change the footprint was about 7.8 GB for `web` and 3.0 GB for `worker`.
Setting `oom_score_adj` in compose recreates the container, so applying it restarted Redpanda and Postgres once and paused ingestion for about a minute.

### Things learned

- **`memswap_limit` equal to `mem_limit` does not block swap on this host.** The cgroup file `memory.swap.max` stays `max`. The memory caps work (`memory.max` is set), but containers can still swap. Check the real value in `/sys/fs/cgroup/system.slice/docker-<id>.scope/memory.swap.max`.
- **`docker update --memory` applies live, but it does not persist.** The limits live in the override file, and the next `up -d` recreates the changed containers.
- **A container's memory figure includes page cache.** ClickHouse showed 6.3 GB, of which 4.5 GB was reclaimable file cache. Use anonymous memory plus swap from `memory.stat` for the real footprint.
- **Swap fills with cold pages of idle processes even when RAM is free.** This is harmless at zero memory pressure, but an idle worker stalls while its pages are read back.
- **More swap is not the fix.** Containers hold about 24 GB of 31 GB. A bigger swap lengthens a stall and delays `earlyoom`, which acts only when free swap is low. Compressed swap (zram) or more RAM would help; more disk swap would not.
- **Web workers creep slowly.** About 1.2 GB per worker after one day, against about 1.5 GB after 12 days on the old setup. The 2 GB RSS limit counts resident pages only, so a worker whose pages sit in swap is never recycled. The 12-hour lifetime covers that.
- **Do not cut web workers below 8.** Over 24 hours (9,077 requests) the requests in flight were 5 at the median, 12 at the 90th percentile, 20 at the 99th and 46 at the maximum.
- **Celery was idle.** The queues were empty, so two processes are enough.
- **ClickHouse queries rarely need more than 4 GB.** Over 7 days: 403,578 queries, 0.35 GB at the 99th percentile, about 127 queries between 4 and 8 GB, and 1,344 that already failed with a memory-limit error.
- **Several products are unused.** In 30 days: about 7 million events, no `$exception` events and no `$ai_*` events, and the logs and traces topics are empty. The ingestion services for those products, about 0.5 GB together, are candidates to stop.

### Checking for a stall

A load average far above the CPU count with an idle CPU means swap thrashing.

```bash
uptime; free -m; head -1 /proc/pressure/memory /proc/pressure/io
```

```bash
vmstat 1 3
```

In `vmstat`, a large `b` column (blocked) and a high `wa` (iowait) confirm it.
List the largest consumers with `ps -eo rss,etimes,comm --sort=-rss | head`, and check `earlyoom` with `journalctl -u earlyoom`.
Commands can hang during a stall, so run long ones detached and write the output to a file.

## Syncing with upstream

The fork syncs by merging `upstream/master` into `master`.
It does not rebase, because a rebase would rewrite the published history.
[`bin/sync-upstream.sh`](../../bin/sync-upstream.sh) belongs to an older two-branch layout and is not used now.
Run every command in this section from the repo root on the Mac, with `master` checked out.

1. Get the real upstream tip.
   The local clone is shallow (`.git/shallow`), so `upstream/master` can stay stale after a fetch that reports success.

   ```bash
   git ls-remote upstream refs/heads/master
   ```

2. Fetch it explicitly, then check that the ref equals the SHA from step 1.
   The fetch takes several minutes and prints nothing while git indexes the pack.

   ```bash
   git fetch upstream master --no-tags
   ```

   ```bash
   git rev-parse upstream/master
   ```

3. Count the incoming commits.

   ```bash
   git rev-list --count master..upstream/master
   ```

4. List the files that upstream and our patches both changed.
   These are the likely conflicts.

   ```bash
   BASE=$(git merge-base master upstream/master); comm -12 <(git diff --name-only $BASE upstream/master | sort) <(git diff --name-only $BASE master | sort)
   ```

5. Scan the incoming code for new limits and outbound calls, and read the context of each hit.
   Repeat the scan for `*.ts` and `*.tsx` with `preflight.cloud|isCloud|hasAvailableFeature`.

   ```bash
   BASE=$(git merge-base master upstream/master); git diff $BASE upstream/master -U0 -- '*.py' | grep -E '^\+.*(is_cloud\(\)|AvailableFeature\.|is_team_limited|[a-z]+\.posthog\.com)'
   ```

6. Check whether upstream changed the compose files.
   The server keeps its own copies in `/root`, and they do not update themselves.
   If this prints anything, port the change to the VM by hand before deploying.

   ```bash
   git diff --stat $(git merge-base master upstream/master) upstream/master -- docker-compose.base.yml docker-compose.hobby.yml
   ```

7. Merge.

   ```bash
   git merge upstream/master --no-edit
   ```

8. Confirm that each patch survived.
   Every command must print a match.
   The patch table above lists all patched files.

   ```bash
   grep -n 'if self.action == "list"' ee/api/conversation.py; grep -n '"type": "disabled"' ee/hogai/core/agent_modes/executables.py; grep -n 'except anthropic.APIStatusError' ee/hogai/core/agent_modes/compaction_manager.py; grep -n 'app-restricted' docker-compose.base.yml; grep -n 'UnlimitedOffCloudThrottle, UserRateThrottle' posthog/rate_limit.py; grep -n 'not is_cloud' products/alerts/backend/llm_detector_limits.py products/review_hog/backend/reviewer/push_gate.py; grep -n 'if is_cloud() and KnowledgeLibrary.objects.filter' products/business_knowledge/backend/libraries.py; grep -n 'WORKFLOW_TASK_RATE_CAP_PER_DAY if is_cloud() else None' products/tasks/backend/logic/services/workflow_tasks.py; grep -n 'OPENROUTER_HOST}/api/v1' products/ai_observability/backend/llm/providers/openrouter.py; grep -n 'WORKFLOW_SCAN_RATE_CAP_PER_DAY if is_cloud() else None' products/workflows/backend/presentation/views/workflow_vision_requests.py; grep -n 'if caps.per_workflow is not None' products/replay_vision/backend/observation_requests.py; grep -n 'the active AI summary cap applies only on Cloud' products/subscriptions/backend/logic/summary_quota.py; grep -n 'every feature is always unlocked' products/legal_documents/backend/logic/__init__.py; grep -n 'UnlimitedOffCloudThrottle, _TeamBucketRateThrottle' posthog/rate_limit.py; grep -n 'UnlimitedOffCloudThrottle, UserRateThrottle' products/signals/backend/throttles.py; grep -n 'UnlimitedOffCloudThrottle, _SignalReportTaskThrottle' products/tasks/backend/presentation/views/api.py; grep -n 'any number of AI discussions' products/signals/backend/task_run_artefacts.py; grep -n 'any number of datasets' products/ai_observability/backend/dataset_service.py; grep -n 'UnlimitedOffCloudThrottle, UserRateThrottle' products/marketing_analytics/backend/api.py; grep -n 'the rescan cooldown applies only on Cloud' products/marketing_analytics/backend/services/conversion_recommendations.py; grep -n 'the per-team alert cap applies only on Cloud' products/logs/backend/alert_creation.py products/replay_vision/backend/api/vision_alerts.py; grep -n 'the per-alert destination cap applies only on Cloud' products/replay_vision/backend/api/vision_alerts.py; grep -n 'no billing service to update, so report success' ee/billing/billing_manager.py; grep -n 'class AEOPromptSuggestions[A-Za-z]*Throttle(UnlimitedOffCloudThrottle' posthog/rate_limit.py; grep -n 'class AIObservabilityEvaluationJudgeTest[A-Za-z]*Throttle(UnlimitedOffCloudThrottle' posthog/rate_limit.py; grep -n 'class AEOKeywordSuggestions[A-Za-z]*Throttle(UnlimitedOffCloudThrottle' posthog/rate_limit.py; grep -n 'class AEOSetup[A-Za-z]*Throttle(UnlimitedOffCloudThrottle' posthog/rate_limit.py; grep -n 'the retained dataset item version cap applies only on Cloud' products/ai_observability/backend/dataset_service.py; grep -n 'the clustering job cap applies only on Cloud' products/ai_observability/backend/api/clustering_job.py; grep -n 'the tag rule cap applies only on Cloud' products/error_tracking/backend/logic/issue_tags/rules.py; grep -n 'with no email configured, an identity provider login skips the emailed proof' posthog/api/authentication.py; grep -n 'with no email configured, an identity provider signup needs no emailed proof' posthog/api/signup.py; grep -n "the per-team cap on a source's alerts applies only on Cloud" products/alerts_platform/backend/logic/platform_writes.py; grep -n 'the error tracking alert cap applies only on Cloud' products/error_tracking/backend/logic/alerts.py; grep -n 'never call the billing service, as in get_billing' ee/billing/billing_manager.py; grep -n 'training runs, live pipelines and spend are not capped off Cloud' products/autoresearch/backend/limits.py; grep -n 'class TicketAiRerunBurstThrottle(UnlimitedOffCloudThrottle' posthog/rate_limit.py; grep -n 'the daily naming cap applies only on Cloud' products/replay_vision/backend/highlight_themes.py; grep -n 'the per-person cap on open runs applies only on Cloud' products/business_knowledge/backend/playground.py; grep -n 'any number of personal API keys' posthog/models/personal_api_key.py
   ```

9. Patch any new gate found in step 5, then commit.
   Add a row to the patch table and a line to the sync log below.

10. Push over SSH.
    The HTTPS token has no `workflow` scope, and GitHub rejects a push whose history changes workflow files.

    ```bash
    git push git@github.com:<github-user>/posthog.git master
    ```

## Building the image

The image is pushed to Docker Hub, and the VM only pulls it.
Build it on GitHub when you can, and on the Mac as the fallback.

### On GitHub

The `<github-user>/posthog-selfhost-build` repository holds one workflow, "Build self-hosted image".
It checks out this fork at the ref you give it, builds `Dockerfile` natively for `linux/amd64`, and pushes the `selfhost` tag and a dated `sync-YYYYMMDD-<commit>` tag.

- It runs only when started by hand, so upstream changes never start a run or send a notification.
- GitHub Actions stays switched off on this fork. Turning it on would start the upstream workflows on every sync push, including new ones that no setting can disable in advance.
- The builder repository needs the `DOCKERHUB_USERNAME` variable and the `DOCKERHUB_TOKEN` secret, a Docker Hub access token with read and write access.
- No build secret is passed, so the Dockerfile's source map upload to PostHog never runs.

```bash
gh workflow run build-image.yml -R <github-user>/posthog-selfhost-build -f ref=master
```

```bash
gh run watch -R <github-user>/posthog-selfhost-build
```

### On the Mac

1. Docker Desktop needs at least 8 CPUs and 12 GB of memory (Settings, Resources).
   Its 1 CPU and 1 GB default cannot build this image.

   ```bash
   docker info --format 'cpus={{.NCPU}} mem={{.MemTotal}}'
   ```

2. If the build fails with "no space left on device", free the build cache.

   ```bash
   docker builder prune -af
   ```

3. Build and push two tags.
   The dated tag is a rollback target, because `:selfhost` is overwritten on every build.
   Expect 30 to 60 minutes: the amd64 build runs under emulation on Apple Silicon.

   ```bash
   docker buildx build --builder posthog-amd64 --platform linux/amd64 -t docker.io/<dockerhub-user>/posthog-selfhost:selfhost -t docker.io/<dockerhub-user>/posthog-selfhost:sync-YYYYMMDD-SHORTSHA -f Dockerfile --push --progress=plain . > /tmp/build.log 2>&1
   ```

4. Check that both tags point to the same digest.

   ```bash
   docker buildx imagetools inspect docker.io/<dockerhub-user>/posthog-selfhost:selfhost | grep Digest
   ```

This builds only the main image (`web`, `worker`, both Temporal workers).
The seven Node services (`plugins`, `ingestion-*`, `recording-api`) run a separate image, `docker.io/<dockerhub-user>/posthog-selfhost-node:selfhost`.
It was built on 2026-03-31, this flow does not rebuild it, and how it was built is not recorded.

## Deploying to the VM

Connect to the VM as described in the private notes file (`docs/internal/self-hosted-private.md`, gitignored).
Every command below runs on the VM.

1. Tag the running image, so a rollback is one command.
   Use the date of the deploy.

   ```bash
   sudo docker tag docker.io/<dockerhub-user>/posthog-selfhost:selfhost docker.io/<dockerhub-user>/posthog-selfhost:rollback-YYYYMMDD
   ```

2. Optional: back up Postgres before a sync that brings migrations.
   The dump is about 30 MB. Delete it when the deploy is confirmed.

   ```bash
   sudo mkdir -p /data/backups && sudo sh -c 'docker exec root-db-1 pg_dump -U posthog -Fc posthog > /data/backups/pre-deploy.dump'
   ```

3. Pull the new image (about 3 GB).

   ```bash
   cd /root && sudo docker compose -f docker-compose.yml -f docker-compose.override.yml pull web
   ```

4. Recreate the services that use it.
   Compose restarts only the changed services, and `capture` keeps running.
   `web` takes about 10 minutes to start, because migrations run at boot, and Caddy answers 502 until then.

   ```bash
   cd /root && sudo docker compose -f docker-compose.yml -f docker-compose.override.yml up -d
   ```

5. Poll until `web` answers `HTTP/1.1 302`.

   ```bash
   sudo docker exec root-proxy-1 wget -q -O /dev/null -S http://web:8000/ 2>&1 | head -1
   ```

6. Check that the migrations applied.
   The last row must be a new migration.

   ```bash
   sudo docker exec root-db-1 psql -U posthog -d posthog -Atc "select app, name from django_migrations order by id desc limit 1"
   ```

7. Look for unhealthy containers.
   No output means all are healthy.

   ```bash
   sudo docker ps --format '{{.Names}}\t{{.Status}}' | grep -i -E 'unhealthy|restarting|starting'
   ```

8. Open the site and send one PostHog AI chat.
   Then run the checks in "Deploy checklist" that apply to the change.

### Rolling back

Re-tag the rollback image as `:selfhost`, then run step 4 again.
Migrations only move forward, so a rollback across a schema change also needs the Postgres dump restored.

```bash
sudo docker tag docker.io/<dockerhub-user>/posthog-selfhost:rollback-YYYYMMDD docker.io/<dockerhub-user>/posthog-selfhost:selfhost
```

When the deploy is confirmed, delete the dump and prune old images.

```bash
sudo rm -f /data/backups/pre-deploy.dump && sudo docker image prune -f
```

### Things that went wrong before

- **A stale `upstream/master` ref.** A fetch reported success and changed nothing. Always compare with `git ls-remote` (sync step 1).
- **The HTTPS push was rejected.** The token lacks the `workflow` scope. Push over SSH (sync step 10).
- **Docker Desktop was set to 1 CPU and 1 GB.** The build cannot run at that size (build step 1).
- **A `.env` edit restarted `web`.** Compose also recreates services that depend on a changed one, so batch `.env` edits. To restart only the proxy, add `--no-deps`.
- **Server-only files are not in git.** `/root/.env` and `/root/docker-compose.override.yml` hold the allowlist, email settings and worker sizing. Back them up before editing.
- **The allowlist lives in `/root/.env`.** Change `ADMIN_ALLOWED_IPS` (keep it quoted), then recreate only the proxy.

  ```bash
  cd /root && sudo docker compose -f docker-compose.yml -f docker-compose.override.yml up -d --no-deps --force-recreate proxy
  ```
- **Docker Hub serves some layers from CloudFront.** A host that can reach only the Cloudflare download host fails on those layers with a timeout. Copy the tag to `ghcr.io` with the `mirror-ghcr.yml` workflow in the builder repo, pull it there, and tag it with the name the compose file uses. The same trick covers `quay.io` images. The firewall allowed the CloudFront host on 2026-11-14, so direct pulls work again and the mirror is a fallback.
- **A compose update needs the whole bundle.** The server compose files are copies, so a sync that changes them also changes mounted files in the checkout, the image tags, and sometimes `.env`. Dry-run in the live folder (a different folder changes every container's hash), refresh the Rust images, keep the pins that protect this VM, and read each new container's first log lines.
- **Stop the stack before a reboot.** `docker compose stop -t 180` gives ClickHouse, Postgres and Kafka time to exit cleanly. A stop with the default 10 seconds can kill them. Services with `restart: unless-stopped` stay stopped after the reboot, so run `up -d` afterwards.
- **A slow registry has a fast detour.** `ghcr.io` ran at about 1 MB/s from the VM while Docker Hub ran at about 23 MB/s. The `mirror-ghcr.yml` workflow in the builder repo copies any image to `ghcr.io` or to Docker Hub on GitHub's side, with no download to a machine. Mirror to Docker Hub when the source is slow, pull from there, and tag the image with the name the compose file uses.
- **Object storage keys moved into `.env`.** The hobby compose file requires `OBJECT_STORAGE_ACCESS_KEY_ID` and `OBJECT_STORAGE_SECRET_ACCESS_KEY`, and a missing value stops `up`. Generate both once, keep them out of logs and commits, and test a write and a read after the swap.
- **GitHub over SSH can be blocked from the Mac.** The push then goes over HTTPS with `gh` as the credential helper, which has the `workflow` scope that the stored HTTPS token lacks.
- **Set `OIDC_RSA_PRIVATE_KEY` on a new install.** Without it PostHog starts and serves everything except OAuth, and the only sign is a startup warning. The value is a PEM key on one line with literal `\n`, and the compose files do not pass it, so the server override must.
- **The image build can outgrow the GitHub runner.** Upstream builds on larger machines. When the frontend stage fails with `cannot allocate memory`, or the runner "lost communication", the cause is BuildKit building several heavy stages at once. The builder workflow adds 24 GB of swap and sets `max-parallelism = 1` (lowered from 2 on 2026-12-02); if the runner still starves, add swap or a larger runner before touching the Dockerfile.

## Operational notes

Host-specific details (domain, addresses, SSH access, firewall, mail server) are kept in `docs/internal/self-hosted-private.md`, which is gitignored.
Do not write hostnames, IP addresses, ports or account names into tracked files.

- **The network config must match the NIC's MAC address.** After a NIC change, a stale MAC makes netplan skip the config without an error. The VM then falls back to the provider's DHCP DNS, which may not resolve names, and Caddy, the AI calls and outbound mail all fail. Check `resolvectl status` after any NIC change.
- **The VM's outbound IP is its public floating IP.** Anything that allowlists this server, such as a mail relay or a partner API, must allow that address.
- **Email is disabled** (`EMAIL_ENABLED=false` in `.env` and the instance setting). With email enabled, PostHog requires email verification at login and sends a new-device notification synchronously. An unreachable SMTP host then blocks each login for about two minutes before it fails. Turn email on only after the mail server allows the VM's public IP.
- **Never publish a container port on `0.0.0.0` unless it should be public.** The host firewall does not filter ports that Docker publishes. Bind internal ports to `127.0.0.1`.
- **Old data volumes are kept on purpose.** `root_clickhouse-data`, `root_postgres-data`, `root_redis7-data` and `root_objectstorage` (about 13.5 GB) are named Docker volumes that no container mounts, because the override uses bind mounts under `/var/lib/posthog`. The ClickHouse one is larger than the live data and was written until Sep 16, so it may hold events the live copy lacks. Compare before deleting. If the override's bind mounts are ever removed, compose would silently switch to these stale volumes.
- **Web concurrency is set by `GRANIAN_WORKERS`, not `WEB_CONCURRENCY`.** Under ASGI a sync Django view holds its whole worker until it finishes (`bin/docker-server`), so the worker count is the maximum number of concurrent requests. The upstream default of 4 made every page (30+ parallel API calls) queue while 16 CPUs sat idle. The server override sets `GRANIAN_WORKERS=8` (about 1.2 GB each), `GRANIAN_WORKERS_MAX_RSS=2048` so Granian respawns any worker that creeps past 2 GB, and `GRANIAN_WORKERS_LIFETIME=43200` so each worker restarts every 12 hours. The count was 14 until the 2026-10-03 memory stall, when 14 workers no longer fit in RAM. `WEB_CONCURRENCY` only controls Celery (`bin/docker-worker-celery`); it is set to 2 on the `worker` service (upstream default is one process per CPU), together with `CELERY_MAX_MEMORY_PER_CHILD`. `vm.swappiness=10` (`/etc/sysctl.d/99-tuning.conf`) keeps idle-but-needed pages such as Redpanda's out of swap.
- **Measured capacity (same 5-endpoint mix, generator in another container).** 10 workers plateaued at about 27 requests per second; 14 workers reach about 33. At 48 concurrent requests the p90 fell from 4.3 s to 3.0 s; below about 12 concurrent requests nothing changed. Postgres is now the next limit (about 3 CPU cores at saturation, roughly 95 ms of Postgres CPU per request). These numbers are from the 14-worker setup. The server now runs 8 workers, so peak throughput is lower; see "Memory stall and the limits that followed".
- **Every request opens a new Postgres connection.** `CONN_MAX_AGE` is hard-coded to 0 in `posthog/settings/data_stores.py` (two places) and costs about 18 ms per request against 0.12 ms for a query on an open connection. Making it an env setting is the obvious next step, but the async AI code paths run ORM calls in pool threads that would each keep a connection. If tried, also set Postgres `idle_session_timeout` and `max_connections`, and turn on `CONN_HEALTH_CHECKS`.
- **Caddy compresses HTML and JSON only** (`encode zstd gzip` in `docker-compose.base.yml`, minimum 1 KB). Streaming `text/event-stream` responses, such as PostHog AI chat, are not compressed on purpose, so they are not buffered.
- **Hashed static files are cached for a year.** Caddy sets `Cache-Control: public, max-age=31536000, immutable` on `/static/*-<8 hash chars>.<ext>` (JS, CSS, source maps, fonts). Unhashed files such as `array.js` and `Inter.woff` keep the app's 1-hour cache.
- **Four Temporal workers run, and most queues have none.** Each worker serves exactly one task queue, and the queue names cannot be merged outside debug mode.
  - `temporal-django-worker` serves `max-ai-task-queue` (AI chat).
  - `temporal-django-worker-general` serves `general-purpose-task-queue`, which had no worker until 2026-09-20.
  - `temporal-django-worker-analytics` serves `analytics-platform-task-queue`: SQL editor exports, subscriptions and insight alerts. It was added on 2026-10-04. Before that, exports stayed in `Running` with a 2-event history until the workflow timed out after 35 minutes.
  - `temporal-django-worker-warehouse` serves `data-warehouse-task-queue`: every warehouse source sync (Google Search Console, databases, SaaS sources). Without it a connected source stays in `Running` and never imports a row. It also needs the source's own OAuth settings, such as `GOOGLE_SEARCH_CONSOLE_APP_CLIENT_ID` and `GOOGLE_SEARCH_CONSOLE_APP_CLIENT_SECRET`, and `DATA_WAREHOUSE_REDIS_HOST` and `DATA_WAREHOUSE_REDIS_PORT` (the in-stack Redis), which hold sync checkpoints and locks. `web` needs the OAuth settings as well, to start the connection.
  - All four are defined in the server-only `docker-compose.override.yml` with `extends` plus a shared environment anchor, so they reuse the AI worker's settings. Each uses about 0.9 GB of RAM.
  - The code defines 26 queues. The other 23 have no worker, including batch exports, data-warehouse imports, experiment recalculation, replay video export and the PostHog Code tasks. Add a worker only when you need that feature.
  - Find unserved queues with `tctl taskqueue describe --taskqueue <name>` (an empty poller list means nobody serves it). A workflow on such a queue shows only started and task-scheduled events.
  - A new worker needs about 90 seconds to start polling, and a task that waited in the backlog can take a few more minutes to be delivered.
- **Every Temporal worker needs the same secrets and storage settings as `web`.** The shared worker environment (`tdw_env` in the server override) carries `ENCRYPTION_SALT_KEYS`, `OBJECT_STORAGE_ENABLED` and `USE_LOCAL_SETUP`.
  - **A worker without `ENCRYPTION_SALT_KEYS` corrupts encrypted rows.** It reads a stored value as unreadable ciphertext, then saves it back encrypted again with PostHog's built-in default key. Each affected value then carries two layers and fails with `Config field '<name>' is still encrypted`, in `web` as well. Start no worker before the key is set. To repair a row, peel the layers with both the real key and the default key (`00beef0000beef0000beef0000beef00`) and save the plain value: `cryptography`'s `MultiFernet` over `settings.ENCRYPTION_SALT_KEYS` plus the default key does it, run from `manage.py shell`.
  - **`USE_LOCAL_SETUP=1` is required on every Django process, `web` included.** With `DEBUG=0` the warehouse code otherwise looks for real AWS credentials (`Unable to locate credentials`). The setting makes the write side (Temporal) and the read side (HogQL through ClickHouse) use the in-stack object store.
- **Materialized columns (dmat) do not work on this instance.** Tried 2026-09-20 and reverted. PostHog blocks `$`-prefixed system properties from materialization (`$host`, `$pathname`, `$current_url` are the most-read properties in slow queries). For custom properties the backfill fails with `Table posthog.dmat_slot_assignments does not exist`: that table and its dictionary are defined only in the newer HCL schema files (`posthog/clickhouse/hcl/`) and no numbered ClickHouse migration creates them on a hobby install. Other HCL-only objects may be missing as well. The weekly schedule function `create_or_update_weekly_dmat_backfill_schedule` is also never called anywhere in the repo. Diff the HCL schema against the live ClickHouse before retrying.
- **`web` takes about 10 minutes to start** after a recreate or reboot (migrations run at boot). Expect 502 from Caddy until it is up.

## Sync log

- **2026-09-19, merged upstream `4b1cbedf39a` (563 commits) into the fork.** Done as a merge, not a rebase. No conflicts. Reviewed the incoming diff for new gates: only the two frontend AI-subscription gates needed a patch (row 9). Checked and left alone: `_toolbar_entitlements` (already unlocked for non-Cloud), `is_team_over_ai_credit_budget` (reads a quota cache that self-hosted never fills), `LOGS_RETENTION_30D` gating (covered by the all-features-unlocked patch #1), and the new `posthog.llm.gateway_client` (only calls the URL configured in `LLM_GATEWAY_URL`, so nothing goes to a PostHog-owned host).
- **Gotcha: this local clone is shallow** (`.git/shallow`). `git fetch upstream` can report success while leaving `upstream/master` stale, and `git rev-list --count` against it is meaningless. Compare with `git ls-remote upstream refs/heads/master` before trusting the ref, and fetch `upstream master` explicitly.
- **2026-10-04, merged upstream `c5a6ef7f126` (3,211 commits, 2026-09-20 to 2026-10-04) into `master`.** Done as a merge. Seven files conflicted, all billing and license patches.
  - Upstream deleted `ee/api/license.py` and `ee/tasks/send_license_usage.py` (legacy license endpoints and usage task), so the deletions were accepted. Nothing references them.
  - Import-only conflicts in `ee/api/billing.py`, `posthog/utils.py` and `posthog/tasks/usage_report.py` were resolved as unions, then the imports that became unused were removed.
  - Upstream moved the Stripe shared-payment-token call into `BillingManager.authorize_with_shared_payment_token`. The Stripe file keeps upstream's code plus our `is_cloud()` gate, and the manager method is gated too.
  - Upstream added a whole organization billing API (`ee/api/organization_billing.py`). It reaches the billing service through `_organization_get`, `get_organization_timeseries` and `get_organization_export`, which are now gated.
  - The merge dropped the `settings` import that upstream's new webhook-signature helper in `billing_manager.py` needs. `ruff --select F821` found it. Run that check after every merge.
  - Whole-tree audit for outbound calls and limits found the four new patches above (rows 10 to 13). Verified safe or left alone: frontend Cloud-only pages (Billing, Legal documents, My tickets, startup program), the dark-launched taxonomic search, the per-team Business knowledge caps (500 and 10,000 sources), and the status-page poll (skipped without a region).
  - The TypeSafe client (`posthog.egress.typesafe`, "System One" models such as Jev) is third-party, needs `TYPESAFE_API_KEY` and makes no call without it. It serves the signals safety judge, the HogQL `jev()` and `decide()` functions, AI observability evaluation judges and replay-vision search reranking. Set the key only in the server's `.env`, never in git.
  - Organization creation is closed by default through `ORG_CREATION_ENABLED`, which is a deliberate hardening change and not a limit to remove.
  - The Python base image moved from 3.13 to 3.14 in the Dockerfile, which makes this the riskiest image build so far.
- **2026-10-07, merged upstream `2b5f974ed60` (533 commits, 2026-10-04 to 2026-10-07) into `master`.** Done as a merge with no conflicts. The working-tree patches for rows 6, 14 and 15 were committed first.
  - All patch checks in "Syncing with upstream" step 8 passed. `ruff --select F821,F811,F401` over the changed Python files passed.
  - Added row 16: the Today report's new Jev throttles are AI usage limits.
  - `docker-compose.base.yml` gained `CAPTURE_OUTPUT_*_TOPIC` variables on the three capture services. The server runs a pinned older capture image and a deploy pulls only `web`, so the server copy needs them only when the capture image is pulled again.
  - Checked and left alone: the new turn suggestions in PostHog AI (behind a PostHog feature flag that a self-hosted install never receives, and a failed draft or judge call offers nothing), the new export and ClickHouse burst throttles (abuse protection, not AI usage), and the MCP hint (hidden off Cloud and dev by upstream).
  - No new `is_cloud()` or `AvailableFeature` gate and no new outbound call to `*.posthog.com` in the incoming Python code. The `us.posthog.com` hits are test strings.
  - Built `sync-20261007-71bf8017186` (also `:selfhost`) and deployed it on 2026-10-07. `web` answered 302 after about 7 minutes, the new migrations applied, no container was unhealthy, and a real PostHog AI chat built an insight and answered in about 30 seconds.
  - Known and left alone: the Celery worker logs a caught `NoCredentialsError` from the SES reputation poll (`products/workflows`), because no AWS email account is configured. Replay vision needs search attributes registered, workers for `replay-vision-task-queue` and `session-replay-task-queue`, a Gemini key and the rasterizer, so the summarize button fails with "Couldn't start the summary" until then.
- **2026-10-11, merged upstream `6c9471a457d` (950 commits, 2026-10-07 to 2026-10-11) into `master`.** Done as a merge. Two files conflicted, and both kept the fork side.
  - `frontend/src/lib/logic/featureFlagLogic.ts`: upstream added `window.JS_POSTHOG_SELF_CAPTURE` to `areClientFeatureFlagsHonored`. The fork keeps `return true`.
  - `docker-compose.hobby.yml`: upstream now binds the Temporal ports to `127.0.0.1`. The fork keeps no host port publish for `temporal` and `temporal-ui`.
  - All 20 patch checks passed (step 8 plus one check per patch row). `ruff --select F821,F811,F401` over the 3,771 changed Python files passed.
  - New `is_feature_available` gates (property access control, XAA authentication, role-based access) and the new `PayGateMini` on property access control are covered by patch #1, which unlocks every feature.
  - No new `is_cloud()` gate and no new outbound call to a PostHog-owned host. The new `ScopedCapture.alias` is already gated by `is_cloud()`. `SELF_CAPTURE_HOST` defaults to empty, so self-capture still goes to `SITE_URL`. The `us.i.posthog.com/batch/` check in batch exports only moved files.
  - Upstream compose changes to port to the server copy before the related images are pulled: ClickHouse `26.9.13.15`, `INTERNAL_REQUEST_TOKEN` on `web`, `worker`, the Temporal worker and the feature-flags service (flag test evaluation fails without it), the HyperCache S3 settings (`x-hypercache-s3`) on the Rust readers, and `PERSONHOG_*` on the Temporal worker (the server override already sets these).
  - Built `sync-20261011-e78fdb95512` (also `:selfhost`) from the merge above. Not deployed: a second sync followed the same day.
- **2026-10-11, merged upstream `239091e0e73` (11 commits) into `master`.** Done as a merge with no conflicts. All patch checks passed, and `ruff --select F821,F811,F401` over the changed Python files passed. No new gate, outbound call or compose change.
  - Built `sync-20261011-59bf0d5a115` (also `:selfhost`, digest `sha256:64a3ff1adfbc`). The first push failed with `invalid content range` from Docker Hub; a rerun pushed from the cache. Not deployed yet.
  - Deployed `sync-20261011-59bf0d5a115` on 2026-10-12, the last upgrade before the move to the new VM. `web` answered 302 after about 11 minutes, because migrations covered four days of upstream changes (last applied: `workflows.0032`). All 39 containers were healthy, capture stayed up, and `web` logged no errors. The server compose copy was not changed, since every new setting is optional. The rollback image is `rollback-20261012`.
- **2026-10-15, merged upstream `d72b7275d24` (923 commits, 2026-10-11 to 2026-10-15) into `master`.** Done as a merge. Only `.gitignore` conflicted, and both entries were kept.
  - All patch checks passed (step 8 plus one check per patch row). `ruff --select F821,F811,F401` over the 4,464 changed Python files passed. The test suite was not run, because the Mac has no PostHog dev environment.
  - Added rows 17 to 19. Row 18 and most of row 17 were older limits that earlier syncs missed.
  - The new AI throttles on logs natural-language queries and the metrics dashboard import inherit the patch #10 base, so they never fire here.
  - Checked and left alone: the AI credit checks in the metrics dashboard import and the Signals buffer (they read a quota cache that self-hosted never fills, and upstream now deletes the quota limiting schedule off Cloud), the Signals daily report limit and the workflows marketing frequency cap (both apply only when a user sets them), and the new `ACCESS_CONTROL` and `ROLE_BASED_ACCESS` feature checks (covered by patch #1).
  - Also left alone: the sandbox AI gateway per-run dollar caps (they apply only to tokens minted on PostHog's hosted gateway, and no worker here serves those task queues), the new account audit, external account, replay vision observation and heatmap history throttles (API abuse protection, not AI usage), and the Unlayer email editor project id (PostHog's own paid Unlayer project).
  - `docker-compose.base.yml` lost the `CAPTURE_V1_SINK_*` variables on `capture` and `capture-ai`. Remove them from the server copy when the capture image is pulled again.
  - Not built or deployed yet.
- **2026-10-15, merged upstream `1e9e04933bf` (7 commits) into `master`.** Done as a merge with no conflicts.
  - All 26 patch checks passed. `ruff --select F821,F811,F401` over the 19 changed Python files passed. The test suite was not run, because the Mac has no PostHog dev environment.
  - No new throttle, count cap, Cloud-only block or outbound call to a PostHog-owned host in the incoming code, and the whole-tree scan for throttles and caps found no new hit.
  - Checked and left alone: the agent prompt button now adds a PostHog MCP server hint to the prompt only on Cloud or in dev. The hint tells the external agent to install the MCP server with the PostHog wizard, which targets PostHog's hosted MCP server, so it has no use here. The prompt itself still opens in every agent.
  - The new in-app delivery of platform alerts carries no cap: `MAX_TITLE_CHARS` only clips the notification title.
  - No compose change.
  - Built `sync-20261014-683c6de07ea` (also `:selfhost`, digest `sha256:8502a09dd91b`) on GitHub. The tag carries the UTC date of the build. Not deployed yet.
- **2026-10-15, merged upstream `99c777b6bde` (249 commits, `1e9e04933bf..99c777b6bde`) into `master`.** Done as a merge with no conflicts. Five files changed on both sides (`posthog/api/project.py`, `posthog/tasks/usage_report.py`, `posthog/utils.py`, the Today views and warehouse row tracking), and the fork patches in each survived the auto-merge.
  - All 28 patch checks passed (26 before this sync, plus one for each new row). `ruff --select F821,F811,F401` over the 814 changed Python files passed. The test suite was not run, because the Mac has no PostHog dev environment.
  - Added rows 20 and 21. Row 21 was an older limit that earlier syncs missed.
  - The new workflow data suggestions endpoint uses the AI throttles on the patch #10 base, so they never fire here. Its analytics client reports to PostHog only on Cloud, so it sends nothing from here.
  - Checked and left alone: the trace summarization concurrency default (20 teams at once, bounds worker load), the Business knowledge semantic search document cap (bounds one ClickHouse query), the new usage counter comparison in quota limiting (Cloud billing only), and the new `DATA_COLOR_THEMES` and replay retention feature checks in the team serializer (covered by patch #1).
  - The project settings help text for the workflow task caps still names the Cloud defaults. Leaving the field empty means no cap here.
  - No compose change.
  - Built `sync-20261015-6cba1e1c8cc` (also `:selfhost`, digest `sha256:b8f53971dbea`) on GitHub. Not deployed yet.
- **2026-10-15, fork change outside a sync.** Added row 22 after an audit of direct AI provider calls. Every other model client reads its endpoint from `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL` or `GOOGLE_GEMINI_BASE_URL`. Hosts still hardcoded, and why they stay: TypeSafe (off without `TYPESAFE_API_KEY`), Inkeep docs search (off without `INKEEP_API_KEY`), the Rust embedding worker and `services/llm-gateway` (not deployed).
  - Built `sync-20261015-4f40514f349` (also `:selfhost`, digest `sha256:8644bd0ee6a7`) on GitHub. Not deployed yet.
- **2026-10-18, merged upstream `2dd2195a01a` (474 commits, `99c777b6bde..2dd2195a01a`) into `master`.** Done as a merge with one conflict.
  - Conflict: upstream moved `ee/api/subscription.py` to `products/subscriptions/backend/presentation/views.py` and typed `_ai_create_gate_reason`. Kept the upstream signature without the "only available in PostHog Cloud" block (patch #1). The same move also carried the fork's adblock probe guard to `frontend/src/scenes/onboarding/sdks/hooks/useAdblockDetection.ts`.
  - All 32 patch checks passed (29 before this sync, plus three for the new rows). `ruff` over the changed Python files passed. The test suite was not run, because the Mac has no PostHog dev environment.
  - Added rows 23 and 24. Row 24 was an older limit that earlier syncs missed.
  - The whole-tree scan found no new model-call throttle and no new "only available in PostHog Cloud" block.
  - Checked and left alone: the transactional email throttles (600 a minute, 20,000 an hour per key and per project, they bound API floods) and the email quota answer from the plugin server (the quota comes from Cloud billing). The Slack bot and PostHog Code AI credit quota checks (only Cloud billing fills them). The support ticket panel in the new Today layout (it files tickets with PostHog). The setup wizard install option (it needs PostHog's hosted wizard). The autoresearch exploration run count, the insight data check read limits and the warehouse source page and history limits (they bound queries and third-party API use).
  - Upstream now enforces the app Content Security Policy on shared and embedded documents on Cloud. Self-hosted (hobby) installs still send the policy as report-only.
  - Compose: `docker-compose.base.yml` raises the Redpanda `nofile` ulimit to 65536. The server copy needs the same change only if it runs that Redpanda service from its own compose file.
  - Built `sync-20261018-df5163a1f3f` (also `:selfhost`, digest `sha256:56c4f47a217e`) on GitHub. The first run failed at checkout because it was given a short sha, and the builder needs the full one. Not deployed yet.
- **2026-10-20, merged upstream `fd2e8ba0a54` (602 commits, `2dd2195a01a..fd2e8ba0a54`) into `master`.** Done as a merge with two conflicts.
  - `products/legal_documents/backend/logic/__init__.py`: upstream replaced `has_qualifying_baa_addon` with `get_baa_block_reason`, which also blocks startup program organizations. Kept the upstream function and made it return no block when not on Cloud (patch #1). The tests already run as Cloud.
  - `posthog/hogql/transforms/prompt_jev.py`: import-only. Kept the fork's System One client imports (patch #14) and dropped `feature_enabled_or_false`, which upstream stopped using.
  - All 38 patch checks passed (32 before this sync, plus one for the BAA gate and five for the new rows). `ruff` over the changed Python files passed. The test suite was not run, because the Mac has no PostHog dev environment.
  - Added rows 25 to 27. Row 25 was partly an older limit that earlier syncs missed.
  - Checked and left alone: the agent run fan-out cap (10 runs started by one sandbox run) and the sandbox run start budgets (30 an hour, 100 a day per user), because they stop an agent from starting agents in a loop and a person can still start runs. The Replay Vision "free only" scanner draft (the user picks it, and can set a budget instead). The Slack bot and workflow task AI credit checks (only Cloud billing fills them). The concurrent personal API key cap on logs queries, the metrics ClickHouse throttles and the Grafana import size limits (they bound queries). The new `PayGateMini` on the quill activity and access control panels and the subscription count check (covered by patch #1). The evaluations MCP hint (it targets PostHog's hosted MCP server). The out-of-band domain detection in URL validation (Cloud-only logging).
  - New migrations: 3 in `posthog`, 2 in `ee` (dashboard collaborators move to access control and `DashboardPrivilege` is removed), and one or two in 20 products. `products/data_modeling` drops the `datawarehousemodelpath` table, and the subscription models move to the new `products/subscriptions` app. No ClickHouse migration.
  - Removed settings: `ELEVENLABS_API_KEY`, `ELEVENLABS_API_BASE_URL`, `ELEVENLABS_VOICE_ID` and `ELEVENLABS_TTS_MODEL_ID`. New optional settings for warehouse imports and LLM evaluation backfills, all with defaults.
  - No compose change.
  - Built `sync-20261020-f17b2ff3226` (also `:selfhost`, digest `sha256:d6019fcefff5`) on GitHub. The build watcher lost its connection to the GitHub API, but the run finished green. Not deployed yet.

- **2026-10-25, merged upstream `9ebb4dce857` (1239 commits, `fd2e8ba0a54..9ebb4dce857`) into `master`.** Done as a merge with one conflict.
  - `products/subscriptions/backend/presentation/views.py`: upstream moved the subscription write logic to `products/subscriptions/backend/logic/subscription_writes.py` and the active AI summary cap to `products/subscriptions/backend/logic/summary_quota.py`. Took the upstream file. Removed the "only available in PostHog Cloud" block from `_ai_create_gate_reason` again at its new place (patch #1), and moved the summary cap bypass (row 24) to `summary_quota.py`. The test `is_cloud` patches now point at `summary_quota.is_cloud`.
  - All 43 patch checks passed (38 before this sync, plus five for the new rows). `ruff` over the edited Python files passed. The repo-wide `ruff` check reports `F811` in the upstream file `products/signals/backend/test/test_report_pr_assignment.py`, which re-imports pytest fixtures; the fork does not change it. The test suite was not run, because the Mac has no PostHog dev environment.
  - Added rows 28 to 30. Rows 29 and 30 are older limits that earlier syncs missed.
  - Checked and left alone: the experiment recalculation age limit (off unless a PostHog-side feature flag turns it on, and it bounds ClickHouse scans). The signals anomaly scoring query budgets and the error tracking source map example throttles (they bound queries). The first Signals report email (it sends through PostHog's hosted transactional email project and is off without `POSTHOG_TRANSACTIONAL_EMAIL_API_KEY`). The AI gateway dev token mint throttle and dollar caps (they mint tokens for PostHog's hosted gateway). The skills community publish throttles (they publish to PostHog's shared skill store). The pulse pin limit of 4 on the home page (the key numbers row has four places). The new nav panel MCP ad and the setup wizard callout (both need PostHog-hosted services). The email matching monitoring client and the marketing precompute flag audience (Cloud-only telemetry and warm-up; self-hosted teams warm on their next visit). The new `PayGateMini` on organization security settings (covered by patch #1). The subscription count check moved with the subscription code (covered by patch #1).
  - New migrations: 8 in `posthog`, 1 in `ee`, and one or more in 24 products, including the first ones for the new `ai_gateway` and `uptime_monitoring` apps. ClickHouse: 4 new migrations (`0357` to `0360`: an `inserted_at` min-max index on sharded events, a `source_detail` column on platform alert events, logs ingest to APM, and a metrics service freshness projection). Upstream also deleted 19 old `query_log_archive` ClickHouse migrations that it retired.
  - Removed settings: `CLICKHOUSE_HEDGED_APP_QUERIES`, `TASKS_CONTINUE_AS_NEW_ENABLED` and `INBOX_RANKING_TRAINING_LOOKBACK_DAYS`. New optional settings, all with defaults, include `POSTHOG_HOST`, `POSTHOG_PROJECT_ID` and `POSTHOG_TRANSACTIONAL_EMAIL_API_KEY` (PostHog's own transactional email, leave unset), the `DEV_GATEWAY_*` settings (PostHog's hosted AI gateway, leave unset), `COHORT_CSV_UPLOAD_MAX_BYTES` and `COHORT_CSV_UPLOAD_MAX_ROWS`, `HOGQL_JEV_CONCURRENCY` and `CLICKHOUSE_DEFAULT_WORKLOAD`.
  - Compose changes the server copy needs: `docker-compose.base.yml` changes the Postgres healthcheck to `pg_isready -U posthog -h 127.0.0.1`, moves the default ClickHouse image to `ghcr.io/posthog/clickhouse-posthog:26.9.5.2-posthog-aca5bdabb92f`, adds `AI_MAX_EVENT_BYTES: '900000'` and `KAFKA_PRODUCER_MESSAGE_MAX_BYTES: '1000000'` to `capture-ai`, removes `KAFKA_PERSON_STATE_TOPIC` from the personhog leader, and gives `personhog-writer` `ETCD_ENDPOINTS` and `ETCD_PREFIX` in place of `KAFKA_TOPIC`. `docker-compose.hobby.yml` adds a `capture-ai` service.
  - Built `sync-20261024-205ae1fa57f` (also `:selfhost`, digest `sha256:71553a20ebe0`) on GitHub. The tag carries the UTC date of the build. Not deployed yet.

- **2026-10-31, merged upstream `edd20ee7110` (1634 commits, `9ebb4dce857..edd20ee7110`) into `master`.** Done as a merge with five conflicts.
  - `.gitignore`: kept both sides.
  - `ee/billing/billing_manager.py`: upstream made `update_billing` return the billing response, because the new `backfill_billing_organization_users` command reads its status code. Kept the off-Cloud bypass (patch #3), which now returns an empty response with status 204 in place of `None`.
  - `posthog/tasks/usage_report.py` and `products/ai_observability/backend/dataset_service.py`: import-only. Took the union.
  - `ee/support_sidebar_max/max_search_tool.py`: upstream deleted the whole `ee/support_sidebar_max` package, and nothing references it. Accepted the deletion, so its patch #1 and #3 edits go with it.
  - All 49 patch checks passed (43 before this sync, plus one for the billing response and five for the new rows). `ruff` over the edited Python files passed. The repo-wide `ruff` check still reports `F811` in the upstream file `products/signals/backend/test/test_report_pr_assignment.py`, which the fork does not change. The test suite was not run, because the Mac has no PostHog dev environment.
  - Added rows 31 to 34. Row 34 is an older limit that earlier syncs missed.
  - Checked and left alone: the Replay Vision highlight feed throttles, the canvas tool invoke throttle, the trace export throttle, the push token import throttle and the transactional email read throttles (they bound API and query load, not model calls). The Signals final check cap per team per sweep and the anomaly scoring query budgets (fair scheduling and query load). The Signals activity summary MCP calls ceiling (it clamps an operator config value). The HTTP batch export destination allowlist (SSRF protection). The first Signals report email gate (it sends through PostHog's hosted email template). The new `preflight.cloud` checks on the login, signup and 2FA pages (region redirect and PostHog support links). The new `PayGateMini` on organization SSF settings (covered by patch #1).
  - Replay Vision: upstream now sends every Gemini call through the Go AI gateway and removed `REPLAY_VISION_GEMINI_API_KEY`. Without `AI_GATEWAY_URL` and `AI_GATEWAY_API_KEY`, scans, drafts and theme naming fail with `GatewayNotConfiguredError`. Replay Vision was already not working on this instance (see the 2026-10-07 entry), so no fork change was made.
  - New migrations: 8 in `posthog`, 1 in `ee`, and one or more in 24 products, most in `signals` (26) and `replay_vision` (21). ClickHouse: 4 new migrations (`0361` to `0364`: an internal source on logs, a 92-day TTL on flag evaluations, an email status table and more ad ids on sessions v3).
  - Removed settings: `REPLAY_VISION_GEMINI_API_KEY`, `BRAINTRUST_API_KEY`, `CLICKHOUSE_NATIVE_EVENTS_HOST`, `CLICKHOUSE_NATIVE_EVENTS_TEAMS`, `PROVISIONING_SIGNING_REQUIRED_SINCE` and `PROVISIONING_UNSIGNED_GRACE_UNTIL`. New optional settings, all with defaults, include `TEMPORAL_USE_SINGLE_TASK_QUEUE`, `TEMPORAL_WORKER_ROLE`, `PERSONHOG_LIFECYCLE_ADDR`, `PERSONHOG_WRITE_PATH`, `CLICKHOUSE_SESSIONS_CLUSTER`, `LINEAR_APP_WEBHOOK_SECRET`, the `ALERTS_PLATFORM_*` concurrency knobs and the `AEO_*` run settings.
  - Compose changes the server copy needs: `docker-compose.hobby.yml` sets `TEMPORAL_USE_SINGLE_TASK_QUEUE: 'true'` on `web`, `worker` and `temporal-django-worker`, so workflows on other task queues run on the one worker. It also passes `RECORDING_API_JWT_SECRET` (default empty) to `web`, `worker`, `temporal-django-worker` and `recording-api`. `docker-compose.base.yml` has no change.
  - Built `sync-20261031-e2da9a64ff2` (also `:selfhost`, digest `sha256:baf8aaeed0ff`) on GitHub. Not deployed yet.
  - Deployed `sync-20261031-e2da9a64ff2` on 2026-10-31 to the new VM, without changing `.env` or the compose files. The hobby compose changes were not applied: `TEMPORAL_USE_SINGLE_TASK_QUEUE` would move every workflow to one queue, and this VM runs a worker per queue. ClickHouse migration `0364_sessions_v3_more_ad_ids` failed at boot, and `web` restarted in a loop for about 45 minutes. This instance had created `raw_sessions_v3` in the old shape (`uniqExact` counts), and the new ingestion views write `uniq` states. The four v3 objects held no rows, so they were dropped and created again from `posthog/models/raw_sessions/sessions_v3.py`, as the migration's comment says. Then 0364 applied, `web` answered 302, and all 48 containers ran. Last Postgres migration: `workflows.0039_workflowimport`. The rollback image is `rollback-20261031`. The same rebuild is needed after the ClickHouse data is copied from the old server.

- **2026-11-02, merged upstream `50ef6898936` (169 commits, `edd20ee7110..50ef6898936`) into `master`.** Done as a merge with no conflicts. Twelve files changed on both sides, among them `posthog/rate_limit.py`, `products/replay_vision/backend/quota.py`, `products/review_hog/backend/reviewer/push_gate.py` and `products/tasks/backend/logic/services/workflow_tasks.py`, and git merged all of them on its own.
  - All 49 patch checks passed. `ruff` over the 337 changed Python files passed. The test suite was not run, because the Mac has no PostHog dev environment.
  - No new row. No new limit on model calls, count cap or Cloud-only block came in.
  - Checked and left alone: the new Replay Vision clusters throttles (they read stored theme and group names and bound query load; the naming itself is row 33's area). The dashboard chart widget query throttles, the logs query limit of 2,000 rows, the event and playlist list limits and the cohort calculation history limit (they bound queries and page sizes). The Signals anomaly scoring CPU limits per project and fleet and the due list size (query and CPU load). The personal ranking tier caps (the inbox shows at most 5 entries as top and 10 as worth a look; it changes the layout, not what a user can do). The Replay Vision change that turns off scanners that hit their own credit limit or can never run (the limit is a budget the user sets, and the other cases need AI consent or a creator with access). The Slack app and workflow model pins (they limit models to the token pin of PostHog's hosted Go gateway). The routing of `MaxChatOpenAI` through the AI gateway (it applies only with `AI_GATEWAY_URL` set, else the direct path stays). `isMaxAvailable` moved from `maxGlobalLogic` to the new `aiShellLogic` with the same condition.
  - New migrations: `conversations.0079_ticketmacro` (shared reply macros), `signals.0225_anomalyscoringdueinsight` and `signals.0226_signalreport_trgm_fastupdate_off`. No ClickHouse migration.
  - No new or removed setting. No compose change.
  - Built `sync-20261102-0e983322321` (also `:selfhost`, digest `sha256:f6af1cf05efe`) on GitHub. Not deployed yet.

- **2026-11-12, merged upstream `b02ba7ecd46` (3295 commits, `50ef6898936..b02ba7ecd46`) into `master`.** Done as a merge with 14 conflicts.
  - `docker-compose.hobby.yml`: upstream publishes the `temporal` port on loopback. Kept the fork side, which publishes none (patch #4).
  - `ee/billing/billing_manager.py`: upstream added a `timeout` argument to `get_billing`, `_get_default_billing_response` and `_get_products`. Took the new signatures and kept the off-Cloud bypass (patch #3) and the default response that lists every available feature.
  - `ee/settings.py`: took the new `OPENAI_MODEL` default (`gpt-6-luna`) and kept `OPENROUTER_HOST`. Set `OPENAI_MODEL` in the server `.env` to keep a model the OpenRouter-compatible host serves.
  - `posthog/rate_limit.py`: upstream deleted the insight explain throttles (row 31 retired) and added the judge test throttles, now on the `UnlimitedOffCloudThrottle` base (row 36).
  - `products/logs/backend/alert_creation.py`: upstream moved the cap lock into the alerts platform facade and split out `check_alert_slot`. Took the new structure and kept the off-Cloud bypass in `check_alert_slot` (row 29).
  - `posthog/session_recordings/openai_client.py`: upstream deleted it, and nothing references it. Accepted the deletion. The replay AI regex endpoint now builds its client with `build_openai_client`, which needs `AI_GATEWAY_URL` with `AI_GATEWAY_API_KEY`, or `LLM_GATEWAY_URL` with `LLM_GATEWAY_API_KEY`. `OPENAI_API_KEY` alone no longer works for it. The "only available in PostHog Cloud" error there is now a missing-gateway check, so it stays.
  - Import-only or test-only: `products/ai_observability/backend/dataset_service.py`, `products/legal_documents/backend/logic/__init__.py`, `products/signals/backend/task_run_artefacts.py`, `products/tasks/backend/access.py`, `ee/hogai/core/agent_modes/test/test_executables.py`, `products/context_layer/backend/test/test_api.py`, `products/tasks/backend/tests/test_api.py` and `products/tasks/backend/tests/test_workflow_tasks_api.py`. Took the union and kept the `is_cloud` pins.
  - Added rows 35 and 36. Dropped the two insight explain checks and added four new ones.
  - Checked and left alone: the new OAuth device flow, workload trust policy, metric search and write, AEO keyword report and MCP gateway agent throttles (they bound abuse, query load and Postgres work). The context selection per-task throttle (it stops one looping sandbox from holding the shared request slots). The `hideSelfHost` settings sections for billing, legal documents, SSF and the startup program, and the support ticket panel (`isCloudOrDev`; all need PostHog-hosted services). The project count limit of 2,000 stays behind the patch #1 gate.
  - Upstream squashed the Django migrations up to 2026-11-02 (`0001_squash_2026_11_02_initial` and two finalize migrations, with idempotent field adds). It also adds 18 new `posthog` migrations (`1417` to `1433`), including an OAuth device grant, workload trust policies and organization IP restrictions. ClickHouse: 16 new migrations (`0365` to `0380`). Take a Postgres dump before the deploy, and watch the migration run.
  - Compose changes the server copy needs: `docker-compose.hobby.yml` adds a personhog identity service, a publisher and a changelog relay, an `etcd` service, Granian web settings (`GRANIAN_WORKERS`, `POSTHOG_GRANIAN_PRELOAD`, `GRANIAN_WORKERS_LIFETIME`, `GRANIAN_WORKERS_KILL_TIMEOUT`), Celery settings (`CELERY_MAX_TASKS_PER_CHILD`, `GC_FREEZE_BEFORE_POOL_FORK`), `TEMPORAL_SECRET_KEY` and a changed `OPENAI_MODEL` default. Do not apply them without the owner: the personhog services change how identity reads and writes work.
  - Built `sync-20261112-e1437dd6533` (also `:selfhost`, digest `sha256:85e36b2414e0`) on GitHub.
  - Deployed `sync-20261112-e1437dd6533` on 2026-11-12, without changing `.env` or the compose files. The VM could not download one Docker Hub layer, because Docker Hub now serves some layers from CloudFront and that host was not open in the firewall. A manual workflow in the builder repo (`mirror-ghcr.yml`) copied the tag to `ghcr.io/<github-user>/posthog-selfhost-mirror` registry to registry, with the same image manifests. The VM pulled it from there and tagged it `selfhost`. `web` ran the migrations and answered 302 about 13 minutes after the recreate. The Django migrations were all applied and the ClickHouse ones ran. The rollback image is `rollback-20261112` and the Postgres dump is in the backup folder. The hobby compose changes from this sync were not applied.
  - Applied the compose changes the same evening. The server copies of `docker-compose.yml` and `docker-compose.base.yml` had been identical to upstream's files from 2026-10-11, so both were replaced by the repo's current files, after a backup of the compose files and `.env`. The server override got two lines in `x-app-env`: `TEMPORAL_USE_SINGLE_TASK_QUEUE: "false"` (this VM runs one worker per queue) and an `OPENAI_MODEL` default of `gpt-6-luna` (upstream's default, which the OpenRouter-compatible proxy serves as `openai/gpt-6-luna`; the bare name works too). It first kept `gpt-4.1-mini` and moved to `gpt-6-luna` later that day. The `elasticsearch` block left the override, because hobby no longer defines that service (Temporal already used the Postgres visibility store). `CLICKHOUSE_SERVER_IMAGE` in `.env` keeps ClickHouse on its pinned version, which upstream's new default image would have changed. New services: PersonHog identity, publisher, changelog relay, writer, leader, `etcd` and `capture-ai`. The `.env` needed one new value, `RECORDING_API_JWT_SECRET`: the new `recording-api` exits at start without it, and the installer normally generates it. `etcd` comes from `quay.io`, which the VM cannot reach, so the mirror workflow copied it to `ghcr.io` and the VM tagged it with the name the compose file uses. The checkout the compose mounts from was updated to `master` for the new ClickHouse `hobby.xml`, the `signals` ClickHouse user and the new Kafka topic. The Rust images and the Node image were refreshed from `ghcr.io`, with `rollback-20261112` tags for the old ones. The MCP image was not rebuilt, because that build needs the package registries.
  - OS: the 27 pending packages had already been installed earlier that day (Docker 29.9.3, containerd 2.4.2, kernel 6.8.0-149). The remaining three packages were installed and the VM rebooted onto `6.8.0-149-generic` after a clean stop of the stack (all stateful services exited with code 0). Ubuntu 24.04.5 LTS has no newer LTS on offer.

- **2026-11-18, merged upstream `89c1f56e928` (1585 commits, `627851c1ee9`'s base `e570ae1ef5a..89c1f56e928`) into `master`.** Done as a merge with three conflicts.
  - `posthog/llm/system_one_client.py`: upstream replaced the gateway HTTPS check with `resolve_https_ai_gateway_config`. Took it in place of `_usable_gateway` and kept the OpenRouter route (patch #14).
  - `posthog/rate_limit.py`: upstream added AEO keyword suggestion and AEO setup throttles in the place where the fork had moved the AEO prompt suggestion ones, and reworded the alert simulation docstring. Put the new AEO throttles on the `UnlimitedOffCloudThrottle` base next to the others (row 36) and kept the base on the alert simulation throttle.
  - `products/signals/backend/task_run_artefacts.py`: import-only. Took the union.
  - Patch #35 is retired (see its row): checking the Cloud-only gates showed that the Replay Vision API refuses every self-hosted request, so showing its scenes helped nobody.
  - All patch checks passed (four new ones for the AEO classes, one dropped with row 35). `ruff` over the changed Python files passed. The test suite was not run, because the Mac has no PostHog dev environment.
  - Checked and left alone: `ReplayVisionCloudOnly` and the legal documents permission (they need PostHog-hosted services). The GitLab merge request parsing that runs only on Cloud (it needs PostHog's hosted GitLab app).
  - New migrations: 74 across `posthog` (`1434` to `1445`), `ee` and products. ClickHouse: `0381` to `0386`.
  - Compose changes the server copy needs: `docker-compose.hobby.yml` now requires `OBJECT_STORAGE_ACCESS_KEY_ID` and `OBJECT_STORAGE_SECRET_ACCESS_KEY` (a missing value stops `up`) and the object storage service registers its `posthog` identity with them, replacing the dev keys. It also adds `POSTHOG_GRANIAN_SHARED_SOCKET` (default true). The Dockerfile builds a CLI catalog from the MCP tool code. Session replay storage keeps its own keys.
  - Built `sync-20261118-2bb295971b3` (also `:selfhost`, digest `sha256:f50e74dee832`) on GitHub.
  - Deployed on 2026-11-18, with the compose bundle: the new hobby compose file replaced the server copy (the server base file was already identical), the checkout was updated to `master`, and the Rust and Node images were refreshed with `rollback-20261118` tags. The `.env` got two new values, `OBJECT_STORAGE_ACCESS_KEY_ID` and `OBJECT_STORAGE_SECRET_ACCESS_KEY`, generated on the VM. The object storage service registered its `posthog` identity with them and rejects the old dev key. A write, read and delete with the new keys worked, and no service logged an access error. Direct Docker Hub pulls worked this time (the app image took 3.5 minutes at about 23 MB/s). `ghcr.io` stayed slow (about 1 MB/s), so the Node image went through the mirror workflow to Docker Hub (1.6 minutes). `web` answered 302 about 10 minutes after the recreate. All migrations applied and all 56 containers ran. `db`, `clickhouse`, `kafka` and Redis were not recreated.

- **2026-11-21, merged upstream `f854e3cb3f1` (1060 commits, `89c1f56e928..f854e3cb3f1`) into `master`.** Done as a merge with nine conflicts.
  - `ee/api/billing.py`: import-only. Took the union.
  - `ee/billing/billing_manager.py`: upstream added an `authorizer_actor` argument to `claim_coupon`. Took it and kept the off-Cloud early return (patch #3).
  - `posthog/api/oidc.py`: upstream now reads the email from userinfo only and dropped the `email_verified` check, and moved the domain match into `_email_matches_config`. Kept the fork's claim resolution from userinfo and the ID token, and the rule that an explicit false `email_verified` rejects (patch #10, OIDC), and took `_email_matches_config`.
  - `posthog/api/project.py`: took the new imports and the access-rule action maps. Left out `MAX_ALLOWED_PROJECTS_PER_ORG`, which the fork's permission (patch #1) no longer reads.
  - `products/ai_observability/backend/dataset_service.py`: upstream reads the dataset count on the request's connection. Took it and kept the Cloud-only check (row 27).
  - `products/replay_vision/backend/quota.py`: upstream replaced the credit limit with a billing allowance and gives an unsynced org zero credits while it waits for billing. Off Cloud it now gets an unlimited allowance (row 12).
  - `products/signals/backend/throttles.py` and `products/tasks/backend/presentation/views/api.py`: upstream made the report run limits per user from a flag payload, in shared base classes. Put `UnlimitedOffCloudThrottle` on those bases (row 25).
  - `products/tasks/backend/tests/test_api.py`: kept the `is_cloud` pin on the new test body.
  - Added row 37. Updated the replay vision quota check in `patch-checks.txt` and added three new checks. All patch checks passed. `ruff` over the edited files passed. The repo-wide check reports `F811` (pytest fixture re-imports) in the upstream files `posthog/temporal/entitlement_reactions/test_dispatch.py` and `test_repair_workflow.py`, which the fork does not change. The test suite was not run, because the Mac has no PostHog dev environment.
  - Checked and left alone: the persons delete throttles, the external account create throttles and the code verification resend throttle (they protect the API and sign-in from abuse, not model calls). The LLM analytics dataset cap of 100 (row 27 already skips it off Cloud).
  - New migrations: 41 across `posthog` (`1446` to `1451`), `ee` and products. ClickHouse: `0387` to `0391`.
  - Compose and image changes the server needs: `docker-compose.base.yml` moves the default ClickHouse image to a new PostHog build (the server pins its own version in `.env`, so no change) and sets `LOGS_REDIS_TLS` and `TRACES_REDIS_TLS` to false. The hobby compose file has no change. The Dockerfile adds `tini`. The checkout gains a new ClickHouse UDF version (`v13`) and a rebuilt UDF binary, so update it before a deploy.
  - Built `sync-20261121-87fb14982e2` (also `:selfhost`, digest `sha256:0e139c1b211c`) on GitHub.
  - Deployed on 2026-11-21. The new base compose file replaced the server copy (the hobby file was already the same), the checkout moved to `master` for the new ClickHouse UDF, and every image came from Docker Hub: the app image directly, and the Rust and Node images through Docker Hub copies made by the mirror workflow, which now runs one queue per image so copies run side by side. All pulls took about 6.5 minutes. `db`, ClickHouse, Kafka, Redis, object storage and Temporal were not recreated. `web` answered 302 about 8 minutes after the recreate, with no Django migration left and ClickHouse migrations `0387` to `0391` applied.
  - `OIDC_RSA_PRIVATE_KEY` was never set on this instance, so OAuth clients (MCP clients, dynamic client registration and the toolbar sign-in) could not be created. A 2048-bit key was generated on the server into `.env`, and the server override passes it to the app services. The startup warning is gone and `/.well-known/jwks.json` publishes the key.

- **2026-11-24, fork fix without an upstream sync.** SSO users were refused with "We couldn't send a verification email": the 2026-11-21 deploy brought upstream's emailed proof on the first identity provider login, and this instance has no email (`EMAIL_ENABLED` is false; the mail server needs an authenticated mailbox, which the instance does not have yet). Added row 38, which skips the proof off Cloud while email is not configured. Patch checks and `ruff` passed. The test suite was not run.
  - Same day: email was configured on the server (SMTP with STARTTLS through the operator's mail server, an authenticated service mailbox as sender; host and account in the private notes). With email available, upstream's emailed proof on the first identity provider login applies again and row 38 no longer skips it. The password was entered on the server by the operator through a prompt script, never through a chat or a commit.

- **2026-11-24, merged upstream `c69ea14a4e1` (514 commits, `f854e3cb3f1..c69ea14a4e1`) into `master`.** Done as a merge with no conflicts.
  - All patch checks passed. `ruff` over the edited files passed. The repo-wide check still reports `F811` (pytest fixture re-imports) in the upstream file `posthog/temporal/entitlement_reactions/test_repair_workflow.py`, which the fork does not change. The test suite was not run.
  - Added row 39 (alert caps on the alerts platform and error tracking).
  - Checked and left alone: no new model-call throttle came in. The new Today support ticket row hides itself off Cloud (self-hosted has no PostHog support tickets).
  - New migrations: 12 Django migrations and ClickHouse `0392` to `0394`. Compose files and the Dockerfile have no change. The checkout gains `docker/clickhouse/users-dev.xml`, which the hobby compose does not mount.
  - The first build ran out of memory on the GitHub runner in the frontend stage, and a retry with 16 GB of swap thrashed until the runner stopped answering. The builder workflow now adds 16 GB of swap and caps BuildKit at two stages at a time (`max-parallelism = 2`); the Dockerfile stays as upstream has it. Built `sync-20261124-8fb05a3e7ef` (also `:selfhost`, digest `sha256:2bc52051d945`) on GitHub in 36 minutes.
  - Not deployed yet.

- **2026-11-25, merged upstream `868d7e11d52` (267 commits, `c69ea14a4e1..868d7e11d52`) into `master`.** Done as a merge with one conflict.
  - `ee/billing/billing_manager.py`: upstream split `get_billing` and added `get_billing_read_only`, which also reaches the billing service. Kept the fork's early return in `get_billing`, took the new `_build_billing_response`, and gated `get_billing_read_only` and four older methods that had no gate (row 3).
  - Added row 40 (autoresearch). All patch checks passed and the `ruff` lint over the changed files passed. The test suite was not run.
  - Checked and left alone: the dashboard v2 query batch limits per organization and per user (they bound concurrent query load), the Sentry migration and notebook app query throttles (API and query load), and a Cloud-only field on the signup profile step.
  - New migrations: 9 Django migrations and ClickHouse `0395`. The Dockerfile has no change.
  - Compose changes the server copy needs: `docker-compose.hobby.yml` adds a `cyclotron-node-migrate` service (`ghcr.io/posthog/posthog/sqlx-migrate:master`, a one-shot migration of the `cyclotron_node` database), gives the Node services `CYCLOTRON_NODE_DATABASE_URL`, the personhog settings and `UV_THREADPOOL_SIZE`, and names the Node image through `NODE_IMAGES_REGISTRY_URL`. Mirror the new image to Docker Hub before the deploy.
  - Built `sync-20261124-09634c7580e` (also `:selfhost`, digest `sha256:897e8b1956f2`) on GitHub; the tag carries the UTC date of the build. The new `sqlx-migrate` image is copied to Docker Hub as `mirror-sqlx-migrate:master`. Not deployed yet.

- **2026-12-02, merged upstream `9d0387f6fbe` (2230 commits since `868d7e11d52`) into `master`.** Done as a merge with twelve conflicts, each resolved by keeping the fork's behavior on upstream's new code:
  - `bin/deploy-hobby`: took upstream's port check and left out its install telemetry (row 13).
  - `ee/billing/billing_manager.py`: `update_available_product_features` takes a `timeout`; kept its off-Cloud return (row 3).
  - `posthog/api/project.py`: upstream rewrote the project limit permission; kept the fork's (row 1), and `ruff` removed the imports only upstream's version used.
  - `posthog/rate_limit.py`: the translation throttles share a new base, now on `UnlimitedOffCloudThrottle`; the sentiment throttles left upstream; the summarization throttle keeps its base (row 17).
  - `products/alerts_platform/backend/logic/platform_writes.py`: a source cap may be a function of the team; the fork clears it off Cloud after it resolves (row 39).
  - `products/business_knowledge/backend/libraries.py`, `products/replay_vision/backend/api/vision_alerts.py` (the cap now counts every environment of a project) and `products/marketing_analytics/backend/services/conversion_recommendations.py`: kept the Cloud-only checks (rows 20, 30, 28).
  - `ee/hogai/chat_agent/memory/nodes.py`: imports only.
  - Tests: kept the `is_cloud` pins on upstream's new test forms.
  - All patch checks passed (the row 32 check follows the module rename). `ruff` passed over the changed files. The test suite was not run.
  - Checked and left alone: AEO detail, rankings, last run and topic relabel throttles (query and database load), compose-ticket throttles (outgoing messages), bulk hide, tag mutation, model rename and managed warehouse estimate throttles, and the PayGateMini on the activity log (row 1 unlocks it).
  - New migrations: 95 Django migrations and ClickHouse `0396` to `0402`. The hobby compose file moves the email and integration settings into a shared `x-instance-config` block and drops `asyncmigrationscheck`; `topics.txt` adds four CDP topics. The Dockerfile builds the shipped frontend in its own stage.
  - Built `sync-20261202-7f2d415e63b` (also `:selfhost`, digest `sha256:c3d5be21b06b`) on GitHub. The first try failed: the runner ran out of memory and lost contact with GitHub after 55 minutes. The builder now builds one stage at a time with 24 GB of swap, and the retry took 30 minutes.
  - Deployed 2026-12-02, rollback tag `rollback-20261202`. Upstream's `users.xml` and `config.xml` now set options that only ClickHouse 26.7 and later know, so a server held on an older version needs small `remove` overrides in `users.d` and `config.d`. The ClickHouse config files are single-file bind mounts: after a checkout changes them, recreate the `clickhouse` container, or migrations that use a new UDF fail. A `cyclotron_node` database made by hand needs its applied migrations recorded in `_sqlx_migrations` before upstream's `cyclotron-node-migrate` service runs.

