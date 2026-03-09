# Cloud Agent

Generic E2E test runner on AWS EC2. Dispatches ephemeral `c5.xlarge` instances that clone any repo, execute tests defined in `.cloud-agent.yml`, upload artifacts to S3, and self-terminate.

## Architecture

```
GitLab CI / Telegram / CLI
        │
        ▼
  Lambda Orchestrator  ──► DynamoDB (run state)
        │
        ▼
  EC2 Instance (c5.xlarge, Ubuntu 22.04)
        │
        ├── clone repo
        ├── read .cloud-agent.yml
        ├── run setup + tests (with screen recording)
        ├── upload artifacts → S3
        └── send result → SQS → Lambda → Telegram / GitLab MR
```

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

See `.cloud-agent.yml.example` for full reference.

## API

### POST /agents/run

```bash
curl -X POST https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com/agents/run \
  -H "Authorization: Bearer <AGENT_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"branch": "develop", "test_suite": "login"}'
```

**Body fields:**

| Field | Required | Description |
|---|---|---|
| `branch` | ✅ | Git branch to test |
| `test_suite` | ❌ | Suite name from `.cloud-agent.yml` (default: `all`) |
| `repo_url` | ❌ | Override repo URL (uses `REPO_URL` Lambda env var by default) |
| `ami_id` | ❌ | Override AMI (uses launch template default) |

**Response:**
```json
{ "runId": "9ad23052-efb1-412c-aaf0-949bf8fa06f4", "status": "launching" }
```

### GET /agents/{runId}

```bash
curl https://zsdw5rbfc5.execute-api.us-east-1.amazonaws.com/agents/9ad23052-...
```

**Response:**
```json
{
  "runId": "9ad23052-...",
  "status": "completed",
  "branch": "develop",
  "testSuite": "login",
  "instanceId": "i-0abc123",
  "startedAt": "2026-03-09T20:26:50.774Z",
  "finishedAt": "2026-03-09T20:44:12.000Z",
  "durationSeconds": "1041",
  "s3Prefix": "s3://confianca-test-artifacts/9ad23052-.../"
}
```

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

Examples:
- `/test develop` — runs default suite on `develop`
- `/test feature/my-feature login` — runs `login` suite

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

## Lambda Environment Variables

### Orchestrator Lambda (`confianca-orchestrator`)

| Variable | Description |
|---|---|
| `TABLE_NAME` | DynamoDB table name |
| `LAUNCH_TEMPLATE_ID` | EC2 launch template ID |
| `SUBNET_ID` | Subnet for EC2 instances |
| `S3_BUCKET` | S3 bucket for artifacts |
| `AGENT_API_TOKEN` | Bearer token for API auth |
| `RESULT_QUEUE_URL` | SQS queue URL for results |
| `REPO_URL` | Default repo URL (HTTPS with deploy token) |

### Results Lambda (`confianca-results-handler`)

| Variable | Description |
|---|---|
| `TABLE_NAME` | DynamoDB table name |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot API token |
| `TELEGRAM_CHAT_ID` | Telegram chat ID for report delivery |
| `GITLAB_API_URL` | GitLab API base URL |
| `GITLAB_API_TOKEN` | GitLab API token |
| `GITLAB_PROJECT_ID` | GitLab project ID |
| `S3_BUCKET` | S3 bucket for artifact URLs |

## Directory Structure

```
.
├── agent-runner/
│   └── agent-runner.sh        # Script that runs on EC2 instances
│                               # Also lives at s3://confianca-test-artifacts/bootstrap/
├── orchestrator/
│   ├── handler.ts             # Lambda: API routes + SQS consumer + timeout checker
│   ├── notifications.ts       # Telegram & GitLab notifications
│   ├── telegram.ts            # Telegram bot webhook handler
│   ├── package.json
│   └── tsconfig.json
├── cli/
│   └── run-agent.sh           # CLI tool to dispatch agents
└── .cloud-agent.yml.example   # Config file reference for repos
```

## Deploying Lambda Updates

```bash
cd orchestrator
npm install
npm run build            # compiles to dist/handler.js

# Bundle
zip -j dist/orchestrator.zip dist/handler.js

# Deploy
aws lambda update-function-code \
  --function-name confianca-orchestrator \
  --zip-file fileb://dist/orchestrator.zip \
  --region us-east-1
```

## Updating agent-runner.sh

The bootstrap script is stored in S3. Update it with:

```bash
aws s3 cp agent-runner/agent-runner.sh \
  s3://confianca-test-artifacts/bootstrap/agent-runner.sh \
  --region us-east-1
```
