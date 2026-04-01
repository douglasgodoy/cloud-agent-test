# Cloud Agent

Generic E2E test runner on AWS EC2 with Firebase Test Lab integration and AI-powered analysis. Dispatches ephemeral `c5.xlarge` instances that clone any repo, execute tests defined in `.cloud-agent.yml`, upload artifacts to S3, and self-terminate.

## Architecture

```
GitLab CI / Telegram Bot / CLI
        │
        ▼  POST /agents/run
  API Gateway (HTTP API v2)
        │
        ▼
  Lambda Orchestrator (handler)
        ├── writes run → DynamoDB (cloud-agent-runs)
        ├── launches EC2 c5.xlarge via Launch Template
        └── sends Telegram notification
        │
        ▼
  EC2 Instance (cloud-init → agent-runner-ftl.sh)
        ├── clone repo, read .cloud-agent.yml
        ├── build Flutter APKs (app + test)
        ├── send ftl-trigger → SQS ──► Lambda (resultsHandler)
        │       └── uploads APKs to GCS, creates FTL test matrix
        ├── poll S3 for ftl-results.json
        ├── run AI analyzer → report.md + generated tests
        ├── push AI-generated tests → GitLab MR
        └── send result → SQS ──► Lambda (resultsHandler)
                └── updates DynamoDB, notifies Telegram + GitLab MR

  EventBridge (every 5 min) ──► Lambda (timeoutHandler)
        ├── polls FTL matrix status via GCP Testing API
        ├── downloads GCS artifacts → mirrors to S3
        ├── sends Telegram video notification
        └── times out stale runs (>90 min)
```

## Features

- **Ephemeral EC2 instances** — fresh environment per run, no cross-contamination
- **Firebase Test Lab** — Android instrumented tests on real devices via GCP
- **AI analysis** — smart suite selection, post-test failure analysis, auto-generated Dart integration tests (Claude, Gemini, or OpenAI)
- **Telegram bot** — trigger runs and receive results via `/test [branch] [suite]`
- **GitLab integration** — MR comments with results, auto-opened MRs for AI-generated tests
- **CLI** — dispatch runs from terminal or CI pipelines
- **Video recording** — screen capture of test execution uploaded to S3

## AWS Resources

| Resource | Name / ID |
|---|---|
| API | `https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com` |
| DynamoDB table | `cloud-agent-runs` |
| S3 bucket | `confianca-test-artifacts` |
| SQS queue | `cloud-agent-results` |
| Launch template | `lt-0726ac4d14ebf6062` |
| Orchestrator role | `confianca-orchestrator-role` |
| EC2 agent role | `confianca-cloud-agent-role` |

## Repo Configuration

Add `.cloud-agent.yml` to the root of any repo:

```yaml
setup: |
  cd my-app
  npm ci

test: |
  cd my-app
  npm test

suites:
  login: |
    cd my-app
    npm test -- --grep "login"
```

### AI Configuration (optional)

```yaml
ai:
  enabled: true
  provider: claude            # claude | gemini | openai
  model: claude-sonnet-4-6

  context_sources:
    git_diff: true
    git_commits: true
    claude_artifacts: true

  smart_selection:
    enabled: true
    fallback: all

  generate_tests:
    enabled: true
    output_dir: integration_test/ai_generated
    flavor: dev

  report:
    enabled: true
```

See [`.cloud-agent.yml.example`](.cloud-agent.yml.example) for full reference.

## API

### POST /agents/run

```bash
curl -X POST https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com/agents/run \
  -H "Authorization: Bearer <AGENT_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"branch": "develop", "test_suite": "login"}'
```

| Field | Required | Description |
|---|---|---|
| `branch` | Yes | Git branch to test |
| `test_suite` | No | Suite name from `.cloud-agent.yml` (default: `all`) |
| `repo_url` | No | Override repo URL (uses `REPO_URL` Lambda env var by default) |
| `ami_id` | No | Override AMI (uses launch template default) |

**Response:**
```json
{ "runId": "9ad23052-efb1-412c-aaf0-949bf8fa06f4", "status": "launching" }
```

### GET /agents/{runId}

Returns run status and metadata.

**Status values:** `launching` → `completed` | `failed` | `timeout`

### GET /agents/{runId}/artifacts

Returns presigned S3 URLs (1h TTL) for all uploaded artifacts.

## CLI

```bash
export ORCHESTRATOR_URL=https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com
export AGENT_TOKEN=<AGENT_API_TOKEN>

# Dispatch and exit immediately
./cli/run-agent.sh --branch develop --suite login

# Dispatch and watch until completion
./cli/run-agent.sh --branch develop --suite login --watch

# Use a custom AMI
./cli/run-agent.sh --branch develop --ami ami-0abc123
```

## Telegram Bot

Bot: [@lex_tech_lab_bot](https://t.me/lex_tech_lab_bot)

Command: `/test [branch] [suite]`

| Example | Effect |
|---|---|
| `/test develop` | Runs default suite on `develop` |
| `/test feature/my-feature login` | Runs `login` suite on feature branch |

## GitLab CI

```yaml
e2e-cloud:
  stage: test
  script:
    - ./cli/run-agent.sh --branch "$CI_COMMIT_REF_NAME" --suite "${TEST_SUITE:-all}" --watch
  variables:
    ORCHESTRATOR_URL: https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com
    AGENT_TOKEN: $AGENT_API_TOKEN
  when: manual
```

## Directory Structure

```
.
├── orchestrator/              # Lambda functions (TypeScript)
│   ├── handler.ts             # Main handler: API routes, SQS consumer, timeout checker
│   ├── telegram.ts            # Telegram bot webhook handler
│   ├── notifications.ts       # Telegram & GitLab MR notification helpers
│   ├── ftl-client.ts          # GCP JWT auth + Firebase Test Lab API client
│   ├── package.json
│   └── tsconfig.json
├── agent-runner/              # Scripts that run on EC2 instances
│   ├── agent-runner.sh        # Generic test runner
│   ├── agent-runner-ftl.sh    # FTL path: build APKs, trigger FTL, run AI analysis
│   ├── ai-analyzer.js         # Zero-dependency AI analysis tool (Claude/Gemini/OpenAI)
│   ├── setup-android.sh       # Android SDK + emulator setup
│   ├── bootstrap-android.sh   # AMI bootstrap for Android environment
│   └── prompts/               # LLM prompt templates for AI analyzer
├── cli/
│   └── run-agent.sh           # CLI tool to dispatch agent runs
├── scripts/                   # Ops scripts
│   ├── deploy-lambda-ftl.sh   # Build and deploy Lambda zip
│   ├── upload-bootstrap.sh    # Upload agent-runner scripts to S3
│   ├── build-android-ami.sh   # Build Android AMI from base Ubuntu
│   └── setup-firebase-testlab.sh
├── docs/
│   └── plans/                 # Architecture and design decision documents
└── .cloud-agent.yml.example   # Config file reference for consumer repos
```

## Lambda Handlers

All handlers are bundled into a single zip deployed to `confianca-orchestrator`:

| Export | Trigger | Role |
|---|---|---|
| `handler` | API Gateway HTTP v2 | API routes (`/agents/run`, `/agents/{runId}`, `/agents/{runId}/artifacts`) |
| `resultsHandler` | SQS (`cloud-agent-results`) | Processes EC2 results and FTL trigger messages |
| `timeoutHandler` | EventBridge (every 5 min) | Polls FTL status, downloads artifacts, times out stale runs |
| `telegramHandler` | API Gateway (webhook) | Handles Telegram bot `/test` commands |

## Deploying

### Lambda

```bash
cd orchestrator
npm install && npm run build
zip -j dist/orchestrator.zip dist/handler.js
aws lambda update-function-code \
  --function-name confianca-orchestrator \
  --zip-file fileb://dist/orchestrator.zip \
  --region us-east-1
```

Or use the deploy script:

```bash
./scripts/deploy-lambda-ftl.sh
```

### Agent Runner (bootstrap)

```bash
./scripts/upload-bootstrap.sh
```

## Environment Variables

### Orchestrator Lambda

| Variable | Description |
|---|---|
| `TABLE_NAME` | DynamoDB table name |
| `LAUNCH_TEMPLATE_ID` | EC2 launch template ID |
| `SUBNET_ID` | Subnet for EC2 instances |
| `S3_BUCKET` | S3 bucket for artifacts |
| `AGENT_API_TOKEN` | Bearer token for API auth |
| `RESULT_QUEUE_URL` | SQS queue URL for results |
| `REPO_URL` | Default repo URL (HTTPS with deploy token) |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot API token |
| `TELEGRAM_CHAT_ID` | Telegram chat ID for notifications |
| `GITLAB_API_URL` | GitLab API base URL |
| `GITLAB_API_TOKEN` | GitLab API token for MR comments |
| `GITLAB_PROJECT_ID` | GitLab project ID |
| `GIT_PUSH_TOKEN` | Token for pushing AI-generated tests |

### AI / Firebase Test Lab

| Variable | Description |
|---|---|
| `AI_PROVIDER` | LLM provider (`claude`, `gemini`, `openai`) |
| `AI_MODEL` | Model identifier (e.g., `claude-sonnet-4-6`) |
| `AI_API_KEY` | API key for the chosen AI provider |
| `GCP_SA_KEY_JSON` | Base64-encoded GCP service account JSON |
| `GCP_PROJECT_ID` | GCP project ID for Firebase Test Lab |
| `GCS_BUCKET` | GCS bucket for APK uploads and FTL artifacts |
