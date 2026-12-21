# Disco web security

Disco resolves response headers and permitted browser origins once during startup. Keep deployment settings outside the source tree.

## Interactive content

The default `frame-src` is `'self'`. The widget and visualization frame routes serve separate sandbox documents. The main page accepts authenticated attachments through Blob URLs. Blob workers remain available. The retired hosted preview service has no default frame, image, or API access.

When a display fails, inspect the failing document's response headers and browser console. Check whether the widget frame, the visualization frame, or the parent page issued the request. Keep scripts needed by interactive content inside that frame's policy.

## Configuration

- `security.csp.extras` appends unique sources per directive. `security.csp.override` replaces the directive, including built-in values. Inspect `report_only` and `report_uri` when diagnosing a new policy.
- `security.cors.origins` sets additional exact origins or slash-delimited patterns for list mode. Prefer exact origins. `CORS_ORIGIN` takes precedence. The old `daemon.cors_origins` list is used only when the new setting is absent.
- List mode includes local UI addresses. The private network preflight grant uses the trusted origin check. Wildcard and reflect modes cannot be combined with credentials.
- Remove retired hosted preview settings from older configuration files before upgrading. The current schema validates allowed keys.

## Implementation

- [Configuration resolver](../../packages/core/src/config/security-resolver.ts)
- [Browser origins](../../apps/disco-daemon/src/setup/cors.ts)
- [Response headers](../../apps/disco-daemon/src/setup/security-headers.ts)
- [Application routes and middleware order](../../apps/disco-daemon/src/index.ts)
