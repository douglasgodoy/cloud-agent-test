# AWS Cost Optimization Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Reduce AWS costs by applying retention policies, cleaning up unused resources, and optimizing storage tiers.

**Architecture:** Infrastructure-only changes — no application code modifications. All changes are AWS resource configuration via CLI.

**Tech Stack:** AWS CLI (S3 lifecycle, CloudWatch retention, EC2 AMI/snapshot cleanup, Lambda tuning)

---

## Current State (audited 2026-03-13)

| Resource | Current Cost Driver | Savings Potential |
|----------|-------------------|-------------------|
| S3 (`confianca-test-artifacts`) | 3.0 GiB, all STANDARD, 30-day expiry | Move APKs to shorter retention or cheaper tier |
| CloudWatch Logs | 1.58 GB, **no retention** on any of 22 groups | Set retention → stop paying for infinite log storage |
| EBS Snapshots | 3 snapshots × 60 GB = 180 GB, 2 are unused | Delete 2 old AMIs + snapshots → save ~120 GB |
| Lambda (`results`) | 1024 MB memory | Right-size to 512 MB |
| DynamoDB | PAY_PER_REQUEST, 13 KB | Already optimal |

---

### Task 1: CloudWatch Log Retention (highest impact)

All 22 log groups have **no retention policy** — logs accumulate forever.

**Files:** None (AWS CLI only)

**Step 1: Set 14-day retention on Lambda log groups**

Lambda logs are only useful for recent debugging.

```bash
for group in \
  /aws/lambda/confianca-orchestrator \
  /aws/lambda/confianca-orchestrator-results \
  /aws/lambda/confianca-orchestrator-timeout; do
  aws logs put-retention-policy \
    --log-group-name "$group" \
    --retention-in-days 14 \
    --region us-east-1
done
```

**Step 2: Set 30-day retention on App Runner log groups**

App Runner logs are larger (~1.56 GB) but may be needed for incident investigation.

```bash
aws logs describe-log-groups --region us-east-1 \
  --query "logGroups[?contains(logGroupName, 'confianca')].logGroupName" \
  --output text | tr '\t' '\n' | while read group; do
  aws logs put-retention-policy \
    --log-group-name "$group" \
    --retention-in-days 30 \
    --region us-east-1
  echo "Set 30-day retention on $group"
done
```

**Step 3: Verify retention was applied**

```bash
aws logs describe-log-groups --region us-east-1 \
  --query "logGroups[?contains(logGroupName, 'confianca')].[logGroupName, retentionInDays]" \
  --output table
```

Expected: All groups show `14` or `30` in retention column.

---

### Task 2: S3 Lifecycle — Tiered Retention

Current rule expires everything at 30 days. APKs (~164 MB each) dominate storage but are rarely re-downloaded after a few days.

**Files:** None (AWS CLI only)

**Step 1: Replace lifecycle with tiered rules**

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket confianca-test-artifacts \
  --lifecycle-configuration '{
    "Rules": [
      {
        "ID": "apk-short-retention",
        "Filter": { "Prefix": "" },
        "Status": "Enabled",
        "Transitions": [
          {
            "Days": 3,
            "StorageClass": "INTELLIGENT_TIERING"
          }
        ],
        "Expiration": { "Days": 30 }
      }
    ]
  }' \
  --region us-east-1
```

This moves all objects to Intelligent-Tiering after 3 days (auto-moves to infrequent/archive access based on usage), and still deletes at 30 days.

**Step 2: Verify lifecycle**

```bash
aws s3api get-bucket-lifecycle-configuration \
  --bucket confianca-test-artifacts \
  --region us-east-1
```

Expected: One rule with transition at 3 days and expiration at 30 days.

---

### Task 3: Clean Up Old AMIs and Snapshots

3 AMIs exist, only `ami-0a0b6208a8f14bb0c` is active. The other 2 waste 120 GB of snapshot storage.

**Files:** None (AWS CLI only)

**Step 1: Deregister unused AMIs**

```bash
aws ec2 deregister-image --image-id ami-01227debbe41fcc08 --region us-east-1
aws ec2 deregister-image --image-id ami-0b2f37374e6fc24ac --region us-east-1
```

**Step 2: Delete orphaned snapshots**

After deregistering, find and delete the associated snapshots:

```bash
aws ec2 describe-snapshots --owner-ids self --region us-east-1 \
  --query "Snapshots[*].[SnapshotId, Description]" --output table
```

Then delete the snapshots that referenced the deregistered AMIs:

```bash
# Replace with actual snapshot IDs from the query above
aws ec2 delete-snapshot --snapshot-id <snap-old-1> --region us-east-1
aws ec2 delete-snapshot --snapshot-id <snap-old-2> --region us-east-1
```

**Step 3: Verify only active AMI remains**

```bash
aws ec2 describe-images --owners self --region us-east-1 \
  --query "Images[*].[ImageId, Name]" --output table
```

Expected: Only `ami-0a0b6208a8f14bb0c` listed.

---

### Task 4: Right-Size Lambda Memory

`confianca-orchestrator-results` is at 1024 MB. It polls FTL and writes to DynamoDB — likely doesn't need that much.

**Files:** None (AWS CLI only)

**Step 1: Reduce results Lambda memory to 512 MB**

```bash
aws lambda update-function-configuration \
  --function-name confianca-orchestrator-results \
  --memory-size 512 \
  --region us-east-1
```

**Step 2: Monitor for OOM after next few runs**

```bash
aws logs filter-log-events \
  --log-group-name /aws/lambda/confianca-orchestrator-results \
  --filter-pattern "Runtime.ExitError" \
  --region us-east-1 \
  --limit 5
```

If OOM errors appear, revert to 1024 MB.

---

### Task 5: DynamoDB — TTL for Old Runs

72 items totaling 13 KB — negligible cost, but stale records caused the pipeline blockage. Adding TTL auto-cleans old records.

**Files:**
- Modify: `orchestrator/handler.ts` (add TTL attribute to PutItemCommand)

**Step 1: Enable TTL on the table**

```bash
aws dynamodb update-time-to-live \
  --table-name cloud-agent-runs \
  --time-to-live-specification "Enabled=true, AttributeName=expiresAt" \
  --region us-east-1
```

**Step 2: Add `expiresAt` to new run records**

In `handler.ts`, find the `PutItemCommand` that creates the run record and add:

```typescript
expiresAt: { N: String(Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60) }, // 7 days
```

**Step 3: Build and deploy**

```bash
cd orchestrator && npm run build && zip -j dist/handler.zip dist/handler.js
for fn in confianca-orchestrator confianca-orchestrator-results confianca-orchestrator-timeout; do
  aws lambda update-function-code --function-name $fn --zip-file fileb://dist/handler.zip --region us-east-1
done
```

**Step 4: Commit**

```bash
git add orchestrator/handler.ts
git commit -m "feat: add DynamoDB TTL for automatic run record cleanup"
```

---

## Estimated Monthly Savings

| Change | Estimated Savings |
|--------|------------------|
| CloudWatch retention (stop infinite growth) | ~$0.75/GB/month avoided |
| S3 Intelligent-Tiering | ~10-40% on storage for objects aged 3-30 days |
| Delete 2 old AMI snapshots (120 GB) | ~$6/month (EBS snapshot at $0.05/GB) |
| Lambda right-sizing (1024→512 MB) | Proportional per-invocation savings |
| DynamoDB TTL | Negligible ($), but prevents pipeline blockage |

**Note:** At current scale these are small dollar amounts. The biggest wins are operational (preventing stale data issues) and establishing good habits as usage grows.
