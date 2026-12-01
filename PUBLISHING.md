# Publishing @eventphotos-io/mcp-uploader

The package is published from its own public GitHub repository, so npm can attach provenance. The code is developed
here in `Tritium/mcp-uploader/` and copied to that repository for each release.

## Once

1. **npm.** Sign in to npmjs.com with two-factor authentication on, and create the organization `eventphotos-io` (this
   claims the `@eventphotos-io` scope).
2. **GitHub.** Create the public repository `johnkellyphotos/eventphotos-io-mcp-uploader`. If you use another owner or name, change
   `homepage`, `repository.url` and `bugs.url` in `package.json` to match: npm checks the provenance against
   `repository.url`.
3. **Copy the code.** Copy everything in `Tritium/mcp-uploader/` except `node_modules/`, `dist/` and `build/` to the
   root of that repository (including `.github/` and `package-lock.json`), commit and push to `main`.
4. **Let GitHub publish to npm.**
   - Preferred, trusted publishing (no token): on npmjs.com open the package's **Settings > Trusted publishing**, choose
     GitHub Actions, and enter owner `johnkellyphotos`, repository `eventphotos-io-mcp-uploader`, workflow `publish.yml`, no
     environment. If npm does not offer this before the package exists, publish the first release with a token (next
     point) and set up trusted publishing straight after.
   - First release (or if you prefer a token): create a granular access token on npmjs.com that can publish
     `@eventphotos-io/mcp-uploader` (or any package in the `eventphotos-io` organization for the very first publish), and add
     it to the GitHub repository as the Actions secret `NPM_TOKEN`. Once trusted publishing is set up, delete the
     secret and the token, and in the package settings require two-factor authentication and disallow tokens.
5. **Signing the Claude Desktop extension.** Add the code-signing certificate and its private key (PEM text) as the
   Actions secrets `MCPB_SIGNING_CERT` and `MCPB_SIGNING_KEY`. Without them the workflow stops before publishing.

## Each release

1. Set the same version in `package.json` and `manifest.json` (semver; `npm version` updates only `package.json`),
   commit, copy to the public repository and push.
2. Tag it there: `git tag v1.0.0 && git push origin v1.0.0`.
3. The `Publish` workflow runs the tests and the build on Node 20 and 22, checks the tag matches both versions, builds
   and signs `eventphotos-mcp-uploader-<version>.mcpb` (and verifies the signature), publishes to npm with provenance,
   and creates a GitHub release with the signed `.mcpb` attached.
4. Link the signed `.mcpb` from the help article "Install the upload companion".


The workflow signs the `.mcpb` but does not run `mcpb verify`: `@anthropic-ai/mcpb` 2.1.2 reports its own freshly signed bundles as unsigned (checked 2026-12-01 with `mcpb pack` + `mcpb sign --self-signed`). Re-add the verify step when a release of the tool verifies its own signatures.
