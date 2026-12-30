# noaa-marine-mcp-server - Directory Structure

Generated on: 2026-12-30 00:36:58

```text
noaa-marine-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── noaa-marine-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── noaa-marine-station.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── noaa-marine-find-stations.tool.ts
│   │       │   ├── noaa-marine-get-conditions.tool.ts
│   │       │   ├── noaa-marine-get-current-profile.tool.ts
│   │       │   ├── noaa-marine-get-currents.tool.ts
│   │       │   ├── noaa-marine-get-flood-days.tool.ts
│   │       │   ├── noaa-marine-get-monthly-means.tool.ts
│   │       │   ├── noaa-marine-get-ocean-observations.tool.ts
│   │       │   ├── noaa-marine-get-tide-predictions.tool.ts
│   │       │   └── noaa-marine-get-water-level.tool.ts
│   │       ├── limit-clamp.ts
│   │       └── station-name-guard.ts
│   ├── services/
│   │   ├── coops/
│   │   │   ├── coops-service.ts
│   │   │   ├── current-meter.ts
│   │   │   ├── date-range.ts
│   │   │   ├── flood-days.ts
│   │   │   ├── prediction-class.ts
│   │   │   ├── row-page.ts
│   │   │   ├── sea-level-trend.ts
│   │   │   ├── station-disclaimers.ts
│   │   │   ├── station-state.ts
│   │   │   ├── top-ten-water-levels.ts
│   │   │   └── types.ts
│   │   ├── ndbc/
│   │   │   ├── ndbc-service.ts
│   │   │   ├── observation-age.ts
│   │   │   └── types.ts
│   │   └── geo.ts
│   └── index.ts
├── tests/
│   ├── fixtures/
│   │   ├── coops/
│   │   │   ├── 1612340-20240310-water-level-lst-ldt.json
│   │   │   ├── 1612340-20241103-water-level-lst-ldt.json
│   │   │   ├── 8518750-20221105-20221107-high-low-lst-ldt.json
│   │   │   ├── 8518750-20221105-20221107-predictions-hilo-lst-ldt.json
│   │   │   ├── 8518750-20261221-20261226-water-level-gmt-english.json
│   │   │   ├── 8761724-20210829-20210831-water-level-gmt-metric.json
│   │   │   ├── 8761724-20210829-hourly-height-gmt-metric.json
│   │   │   ├── 9063020-20200101-20251231-daily-mean-igld-lst-metric.json
│   │   │   ├── 9447130-20051030-water-level-lst-ldt.json
│   │   │   ├── 9447130-20240310-hourly-height-lst-ldt.json
│   │   │   ├── 9447130-20240310-water-level-lst-ldt.json
│   │   │   ├── 9447130-20241103-hourly-height-lst-ldt.json
│   │   │   ├── 9447130-20241103-predictions-h-lst-ldt.json
│   │   │   ├── 9447130-20241103-water-level-lst-ldt.json
│   │   │   ├── coops-currents.json
│   │   │   ├── currents-9447130.json
│   │   │   ├── currents-cb0102-bin4-english-gmt.json
│   │   │   ├── currents-cb0102-bin4-english-lstldt.json
│   │   │   ├── currents-cb0102-bin4-metric-gmt.json
│   │   │   ├── currents-cb0102-bin999.json
│   │   │   ├── currents-cb0102-empty-20240101.json
│   │   │   ├── currents-mi0101-bin4-english-lstldt.json
│   │   │   ├── currents-predictions-cb0102-20261226.json
│   │   │   ├── currents-PUG1701-bin33-20170501.json
│   │   │   ├── currents-PUG1701-nobin.json
│   │   │   ├── currents-zz9999.json
│   │   │   ├── htf-annual-8665530.json
│   │   │   ├── htf-annual-9063020.json
│   │   │   ├── htf-annual-9447130.json
│   │   │   ├── htf-annual-9999999.json
│   │   │   ├── htf-monthly-8447386-2026.json
│   │   │   ├── htf-monthly-8665530-2025.json
│   │   │   ├── htf-monthly-8665530-2026.json
│   │   │   ├── htf-monthly-8665530-2027.json
│   │   │   ├── htf-monthly-9447130-2026.json
│   │   │   ├── htf-outlook-8770822.json
│   │   │   ├── htf-outlook-9063020.json
│   │   │   ├── htf-outlook-9419750.json
│   │   │   ├── htf-outlook-9439040.json
│   │   │   ├── htf-outlook-9443090.json
│   │   │   ├── htf-outlook-9447130.json
│   │   │   ├── htf-projection-9063020.html
│   │   │   ├── htf-projection-9447130.json
│   │   │   ├── mdapi-ACT4176-expanded.json
│   │   │   ├── mdapi-cb0102-expanded.json
│   │   │   ├── mdapi-PUG1701-expanded.json
│   │   │   ├── mdapi-SFB1201-expanded.json
│   │   │   ├── mdapi-station-8761724.json
│   │   │   ├── mdapi-station-8775241.json
│   │   │   ├── mdapi-station-9063007.json
│   │   │   ├── mdapi-station-9439201.json
│   │   │   ├── mdapi-station-9447130.json
│   │   │   ├── mdapi-station-pug1515.json
│   │   │   ├── mdapi-station-twc1165.json
│   │   │   ├── pug1515-20271107-currents-6-lst-ldt.json
│   │   │   ├── topten-8665530-english-MLLW.json
│   │   │   ├── topten-8761724-metric-MLLW.json
│   │   │   ├── topten-9063020-english-IGLD.json
│   │   │   ├── topten-9063020-english-LWD.json
│   │   │   ├── topten-9063020-english-MLLW.json
│   │   │   ├── topten-9410678-english-MLLW.json
│   │   │   ├── topten-9439201-english-CRD.json
│   │   │   ├── topten-9447130-english-DTL.json
│   │   │   ├── topten-9447130-english-MLLW.json
│   │   │   ├── topten-9447130-english-NAVD.json
│   │   │   ├── topten-9447130-english-STND.json
│   │   │   └── topten-9999999-english-MLLW.json
│   │   ├── ndbc/
│   │   │   ├── 42043.txt
│   │   │   ├── 46042.txt
│   │   │   ├── activestations.xml
│   │   │   ├── EBSW1.txt
│   │   │   ├── HCGN7.txt
│   │   │   └── TSHF1.txt
│   │   └── sealvltrends/
│   │       ├── english.json
│   │       ├── metric.json
│   │       └── single-8516945.json
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── noaa-marine-station.resource.test.ts
│   │   └── tools/
│   │       ├── coops-date-forms.test.ts
│   │       ├── coops-throttle.test.ts
│   │       ├── limit-clamp.test.ts
│   │       ├── markdown-contract.test.ts
│   │       ├── noaa-marine-find-stations.tool.test.ts
│   │       ├── noaa-marine-get-conditions.tool.test.ts
│   │       ├── noaa-marine-get-current-profile.tool.test.ts
│   │       ├── noaa-marine-get-currents.tool.test.ts
│   │       ├── noaa-marine-get-flood-days.tool.test.ts
│   │       ├── noaa-marine-get-monthly-means.tool.test.ts
│   │       ├── noaa-marine-get-ocean-observations.tool.test.ts
│   │       ├── noaa-marine-get-tide-predictions.tool.test.ts
│   │       ├── noaa-marine-get-water-level.tool.test.ts
│   │       └── station-name-guard.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── coops/
│   │   │   ├── coops-service.test.ts
│   │   │   ├── current-meter.test.ts
│   │   │   ├── date-range.test.ts
│   │   │   ├── flood-days.test.ts
│   │   │   ├── row-page.test.ts
│   │   │   ├── station-disclaimers.test.ts
│   │   │   ├── station-state.test.ts
│   │   │   └── top-ten-water-levels.test.ts
│   │   └── ndbc/
│   │       ├── ndbc-service.test.ts
│   │       └── observation-age.test.ts
│   ├── support/
│   │   ├── coops-http.ts
│   │   ├── coops-station-records.ts
│   │   └── sea-level-trends.ts
│   └── tools/
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
