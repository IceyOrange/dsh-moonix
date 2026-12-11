# Development

Version 0.1.0 defaults to browser OAuth, including on DSH 0.2.2-rc.5. No manual App token is required by default. The plugin uses a local loopback callback, dynamically registered public client, PKCE S256 and state validation. It accepts only the Moonix issuer, expected resource, mcp scope and documented HTTPS OAuth endpoints. Tokens stay in the host credential store; the legacy MCP client consumes the stored access-token reference. Reauthorization and status tools return a real expiring authorization URL; token data and callback codes are never returned to the model.

The default entry uses stable MCP manager, tools, systemPrompt and credentials interfaces. The /token entry remains an explicit manual fallback; /oauth remains the newer native-account entry. These entries must not run simultaneously.

Icon: supplied by the publisher at the specified icon.png path. It was proportionally resized to 506×512 and encoded as lossless WebP after resizing to stay below the 256 KiB metadata limit. The design was not redrawn.

Run npm test and npm pack. Browser OAuth tests mock Moonix HTTP metadata, registration and token responses; these do not prove live service acceptance. Verify a real login, callback, initialization and tool discovery before claiming end-to-end success.

## OAuth lifecycle and compatibility verification

Startup restores saved authorization in the background, or durably claims one automatic browser
onboarding when its credential record is absent. Subsequent loads stay silent;
`moonix_connection_status` is also read-only. Use `moonix_connect` for explicit login or to
retry a saved connection after a network failure. `moonix_disconnect` atomically replaces the host's
`moonix/oauth` grant with a secret-free signout marker and removes the managed `MOONIX_TOKEN` reference; `moonix_switch_account` does
that first, then opens a new authorization attempt. The user still selects their account in
the Moonix browser session: this plugin does not force logout of the website or revoke
server-side consent. As documented by the host, unsetting a managed reference can reveal
an ambient environment/.env value; remove any manually configured MOONIX_TOKEN separately.

Refresh uses read-decide-exchange-replace inside `credentials.modifyRecord`, reusing a
newer grant if another instance has already rotated it. Cross-process exclusion depends
on the host credential provider. Transient errors retry with exponential delays from 1s
to 60s; invalid grants/401 require reauthorization and 403 indicates insufficient scope.
The in-process operation queue and generation checks prevent pending OAuth responses from
restoring credentials after local signout/disposal. Disposal cancels local work but keeps
saved credentials for the next launch. Status exposes fixed diagnostic messages, never raw
host errors, OAuth response bodies, access tokens or refresh tokens.

`npm test` exercises mocked service/host contracts plus real local callback listeners.
`npm run test:package` runs actual `npm pack`, installs the tarball offline into a temporary
folder, imports all three entries, and checks exported metadata/icon resources. CI runs both
on Linux, macOS and Windows with Node 24.9.0 and the latest Node 24 patch. This is not a
live DSH or browser compatibility certification. Keep the existing engines range until
real-host testing justifies any change. Native `/oauth` remains opt-in and unchanged.

Before merging/releasing, manually verify real Moonix login and consent, loopback callback,
MCP tool discovery and a minimal read-only query, network loss/recovery, signout and account
selection on each desktop platform in supported DSH versions. Also verify multi-process
refresh with the actual credential provider. These checks require a real signed-in host;
mocked tests and the CI matrix cannot establish them. No workflow publishes to npm.

## Published-host integration matrix

`npm run test:host -- 0.2.2-rc.2` (or one of the other six pinned versions in
compatibility.json) installs exact published host components in isolation, packs and
installs this plugin, and uses real Cordis, tool registry, system prompt, MCP manager/client,
and file-backed credential services. The remote Moonix endpoint alone is replaced with
a local MCP fixture; OAuth token exchange uses fixture responses. This exercises plugin
load/reload, one-time onboarding and cancellation/retry, independent-process marker
exclusion and persistence, live protocol negotiation/tool listing/read, persistence, refresh coordination,
signout and effect disposal. The newer system-prompt projection and tool registry services
are mounted as required by that host version. CI runs all seven versions separately on Linux,
in addition to the OS/Node matrix. `MOONIX_HOST_TEST_DIR` may reuse a prepared isolated host
installation locally; version identities are asserted before executing the test.

The host manifest range was broadened only after those component integrations passed.
The exact 0.2.3 alpha clause admits the tested prereleases that npm semver excludes from
an ordinary >=0.2.2-rc.2 range. Full desktop installer acceptance and live Moonix consent
remain separate manual checks. See COMPATIBILITY.md and compatibility/host-releases.json
for the older-tag audit: the manager service is absent before 0.2.2-rc.2, so this package
cannot claim working default OAuth on those hosts.

Harness 0.2.3-alpha.1 remains blocked: its published typert-protocol accesses
Context.root, missing from the declared Cordis 4.1.0 npm artifact. The error is reproducible
before mounting Moonix; a test with a newer Cordis does not validate the original pairing.
Do not widen the engine range to include it without verifying the actual desktop bundle.

## Publish to npm

The public package is `@moonix/dsh-moonix`. The internal plugin ID, MCP server name and credential keys remain unchanged. Use Node.js 24.9.0 or newer and an npm account with publishing access to the `moonix` organization. Before publishing, run `npm test`, `npm run test:package`, `npm run test:host` and `npm pack --dry-run`. Check whether the version already exists with `npm view @moonix/dsh-moonix versions --json --registry=https://registry.npmjs.org/` (E404 is expected for an unpublished package). Publish with `npm publish --access public --tag latest` and complete npm authentication. Verify with `npm view @moonix/dsh-moonix@latest version`. The manifest defaults to `latest` for stable releases. Prerelease builds must use an explicit prerelease version and distribution tag.
